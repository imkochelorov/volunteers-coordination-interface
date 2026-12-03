const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require("playwright");

const publicDir = path.resolve(__dirname, "../../../public");
let browser;
before(async () => { browser = await chromium.launch({executablePath: process.env.CHROME_BINARY}); });
after(async () => { await browser?.close(); });

async function workspace(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://127.0.0.1") return route.abort();
    return route.fulfill({path:path.join(publicDir, url.pathname === "/" ? "index.html" : url.pathname)});
  });
  await page.addInitScript(() => {
    const member = {id: 1, name: "Тестовый менеджер", roles: ["manager"]};
    const task = {id: 7, description: "Дежурство", status: "queued", authorId: 1};
    const f = window.fixture = {
      calls: [], task,
      boot: {revision: "r1", csrf: "session-a", user: member, users: [member], tags: [],
        personalTags: [], settings: {}, notifications: [], telegram: {configured: false}},
      questions: [{id: 5, body: "Первый вопрос", state: "open", taskId: 7}],
    };
    const interval = window.setInterval;
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 4000) { window.tick = callback; return 0; }
      return interval(callback, delay, ...args);
    };
    window.fetch = async (pathname, options) => {
      const url = new URL(pathname, location.href);
      f.calls.push(url.pathname + url.search);
      if (f.intercept) {
        const response = await f.intercept(url, options);
        if (response) return response;
      }
      switch (url.pathname) {
        case "/api/bootstrap": return Response.json(url.searchParams.get("since") === f.boot.revision
          ? {unchanged: true, revision: f.boot.revision, telegram: f.boot.telegram} : f.boot);
        case "/api/tasks": return Response.json({tasks: [f.task]});
        case "/api/tasks/7": return Response.json(f.task);
        case "/api/questions": return Response.json({questions: f.questions});
        case "/api/volunteers": return Response.json({volunteers: [{id: 20, managerId: 1, name: "Дежурный"}]});
        case "/api/deliveries": return Response.json({deliveries: []});
        case "/api/hall-checks": return Response.json({checks: f.checks || []});
        default: throw new Error("Unexpected request " + pathname);
      }
    };
  });
  await page.goto("http://127.0.0.1/");
  await page.locator(".board-card").waitFor();
  return page;
}

test("command palette opens without loading the catalog, respects roles and finds finished work across views", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.teams = [{id:15, name:"Logistics", prefix:"LO", canManage:true}];
    fixture.boot.revision = "commands";
    await tick();
    fixture.hidden = {id:49, title:"Раздать ленты", status:"done", assignments:[], authorId:1};
    fixture.intercept = async url => {
      if (url.pathname === "/api/tasks/49") return Response.json(fixture.hidden);
      if (url.pathname === "/api/task-suggestions" && ["ленты","#49"].includes(url.searchParams.get("q"))) return Response.json({tasks:[fixture.hidden]});
      if (url.pathname === "/api/task-suggestions" && url.searchParams.get("q") === "устарело") {
        await new Promise(resolve => { fixture.finishOldSearch = resolve; });
        return Response.json({tasks:[{id:50,title:"Устарело",status:"queued"}]});
      }
    };
  });
  const dialog = page.getByRole("dialog",{name:"Поиск и команды"});
  const input = dialog.getByRole("combobox");
  const option = name => dialog.getByRole("option",{name});
  const before = await page.evaluate(() => fixture.calls.length);
  await page.keyboard.press("Control+k");
  await input.waitFor({timeout:2000});
  assert.ok(await input.evaluate(el => el === document.activeElement));
  await input.evaluate(el => el.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,isComposing:true})));
  assert.ok(await input.isVisible());
  assert.ok(await option("На разбор").isVisible());
  assert.equal(await page.evaluate(() => fixture.calls.length), before);
  await input.fill("Logistics");
  await input.press("Enter");
  await page.locator("h1",{hasText:"Logistics"}).waitFor();
  await page.locator('[data-action="command-palette"]').click();
  await input.fill("устарело");
  await page.waitForFunction(() => fixture.finishOldSearch);
  await input.fill("ленты");
  await option(/Раздать ленты/).waitFor();
  await page.evaluate(() => fixture.finishOldSearch());
  await page.waitForTimeout(50);
  assert.equal(await option(/Устарело/).count(), 0);
  assert.ok(await option(/Раздать ленты/).isVisible());
  assert.ok(await page.evaluate(() => fixture.calls.some(p => {
    const url = new URL(p,location.href);
    return url.searchParams.get("q") === "ленты" && !url.searchParams.has("shift") && !url.searchParams.has("teamId");
  })));
  await input.fill("#49");
  await option(/Раздать ленты/).waitFor();
  await input.press("Enter");
  await page.locator('#task-detail[data-task-id="49"]').waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+f");
  assert.ok(await page.locator('#task-filters [name="q"]').evaluate(el => el === document.activeElement));
  await page.keyboard.press("Control+k");
  assert.equal(await dialog.count(), 0);
  await page.locator("h1").focus();
  await page.keyboard.press("/");
  await input.press("ArrowDown");
  assert.equal(await page.locator("#"+await input.getAttribute("aria-activedescendant")).getAttribute("aria-selected"), "true");
  await input.press("Escape");
  assert.equal(await dialog.count(), 0);
  await page.keyboard.press("Control+k");
  await option("Показать доску").click();
  await page.locator('.task-board[data-layout="board"]').waitFor();
  await page.keyboard.press("Control+k");
  await option("Настроить вид").click();
  await page.locator(".task-display[open]").waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+k");
  await option("Все выполненные").click();
  assert.equal(await page.locator('[data-task-period="history"]').getAttribute("aria-pressed"),"true");
  await page.evaluate(async () => {
    fixture.boot.user.roles = ["organizer"];
    fixture.boot.revision = "commands-organizer";
    await tick();
  });
  await page.setViewportSize({width:390,height:780});
  await page.locator(".mobile-menu").click();
  await page.locator('[data-action="command-palette"]').click();
  assert.equal(await option("На разбор").count(),0);
  assert.equal(await option("Мои волонтёры").count(),0);
  await option("Создать задачу").click();
  const draft = page.locator("#create-task-form [name=description]");
  await draft.fill("Мой черновик");
  await draft.press("Control+k");
  assert.equal(await dialog.count(),0);
  assert.equal(await draft.inputValue(),"Мой черновик");
});

test("team identifiers label a task in both layouts and resolve through scoped and global search", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    Object.assign(fixture.task,{identifier:"HA-7",title:"Отнести воду",canAssign:true});
    const other = {id:8,title:"Без команды",status:"queued"};
    const stage = {id:12,identifier:"СЦ-12",title:"Принести микрофон",status:"queued"};
    fixture.intercept = url => {
      const q = url.searchParams.get("q")?.toUpperCase();
      const tasks = [fixture.task, other, stage].filter(task => !q || task.identifier === q || "#"+task.id === q);
      if (["/api/tasks","/api/task-suggestions"].includes(url.pathname)) return Response.json({tasks});
      if (url.pathname === "/api/tasks/12") return Response.json(stage);
    };
    fixture.boot.revision = "identifier"; await tick();
  });
  const dialog = page.locator("#modal");
  for (const layout of ["Список","Доска"]) {
    await page.getByRole("button",{name:layout,exact:true}).click();
    assert.equal(await page.locator('.board-card[data-open-task="7"] .task-code').innerText(),"HA-7");
    assert.equal(await page.locator('.board-card[data-open-task="8"] .task-code').innerText(),"#8");
    assert.ok(await page.getByRole("button",{name:"Назначить на задачу HA-7"}).isVisible());
  }
  await page.setViewportSize({width:390,height:780});
  const search = page.locator('#task-filters [name="q"]');
  for (const query of ["ha-7","#7"]) {
    await search.fill(query);
    await page.waitForFunction(value => fixture.calls.some(path => {
      const url = new URL(path,location.href);
      return url.pathname === "/api/tasks" && url.searchParams.get("q") === value;
    }),query);
    const card = page.locator('.board-card[data-open-task="7"]');
    await card.click();
    await dialog.locator('#task-detail[data-task-id="7"]').waitFor();
    assert.ok(await dialog.getByText("Задача HA-7",{exact:true}).isVisible());
    await page.keyboard.press("Escape");
  }
  await page.locator("h1").focus();
  await page.keyboard.press("Control+k");
  const input = dialog.getByRole("combobox");
  await input.fill("tc-7");
  await dialog.evaluate(modal => modal.dispatchEvent(new Event("close")));
  await dialog.getByText("Совпадений нет",{exact:true}).waitFor({timeout:3000});
  for (const query of ["ha-7","#7"]) {
    await input.fill(query);
    await dialog.getByRole("option",{name:/Отнести воду.*HA-7/}).waitFor();
  }
  await input.press("Enter");
  await dialog.locator('#task-detail[data-task-id="7"]').waitFor();
  assert.ok(await dialog.getByText("Задача HA-7",{exact:true}).isVisible());
  assert.ok(await page.evaluate(() => fixture.calls.includes("/api/tasks/7")));
  await page.keyboard.press("Escape");
  await page.locator("h1").focus();
  await page.keyboard.press("Control+k");
  await input.fill("сц-12");
  await dialog.getByRole("option",{name:/Принести микрофон.*СЦ-12/}).waitFor();
  await input.press("Enter");
  await dialog.locator('#task-detail[data-task-id="12"]').waitFor();
  assert.ok(await dialog.getByText("Задача СЦ-12",{exact:true}).isVisible());
});

test("a web volunteer can publish to any team or to intake from a personal task view", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    const user = {id:25,name:"Оля",roles:["volunteer"]};
    Object.assign(fixture.boot,{user,users:[user],teams:[{id:2,name:"Hall",prefix:"HA"},{id:4,name:"Logistics",prefix:"LO"}],revision:"personal"});
    fixture.mine = [Object.assign(fixture.task,{authorId:user.id,teamIds:[]})];
    fixture.published = [];
    fixture.intercept = (url,options) => {
      if (url.pathname === "/api/tasks" && options.method === "POST") {
        const draft = JSON.parse(options.body);
        fixture.published.push(draft);
        const id = 7 + fixture.published.length;
        const item = {...draft,id,title:draft.description,authorId:user.id,status:"queued",identifier:draft.teamIds.length ? "HA-"+id : "#"+id};
        fixture.mine.push(item);
        return Response.json({tasks:[item]});
      }
      if (url.pathname === "/api/tasks") return Response.json({tasks:fixture.mine});
      const task = fixture.mine.find(task => url.pathname === "/api/tasks/"+task.id);
      if (task) return Response.json(task);
    };
    await tick();
  });
  const sidebar = page.locator("#sidebar");
  await page.getByRole("heading",{name:"Мои задачи",exact:true}).waitFor();
  assert.ok(await sidebar.getByRole("button",{name:"Мои задачи",exact:true}).isVisible());
  for (const selector of ["[data-team-dashboard]","[data-nav=questions]","[data-nav=volunteers]","[data-nav=teamInbox]","[data-nav=deliveries]","[data-nav=admin]"]) {
    assert.equal(await page.locator(selector).count(),0,selector);
  }
  for (const teams of [[],[2,4]]) {
    await page.locator(".board-create-desktop").click();
    const form = page.locator("#create-task-form");
    const title = teams.length ? "Привезти воду" : "Сломалась тележка";
    await form.getByLabel("Описание").fill(title);
    for (const id of teams) await form.locator('input[name=teamIds][value="'+id+'"]').check();
    await form.getByRole("button",{name:"Опубликовать"}).click();
    await page.locator("#modal h2",{hasText:title}).waitFor();
    assert.equal(await page.locator("#task-detail [data-task-action],#task-detail [data-action=reset-task],#task-detail form").count(),0);
    await page.keyboard.press("Escape");
    await page.locator(".board-card-description",{hasText:title}).waitFor();
  }
  assert.deepEqual(await page.evaluate(() => fixture.published.map(draft => draft.teamIds)),[[],[2,4]]);
});

test("admin can create Telegram-only and web-enabled volunteers in the same form", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.user.roles = ["admin"];
    fixture.boot.revision = "volunteer-access";
    fixture.usersSaved = [];
    fixture.intercept = (url,options) => {
      if (url.pathname !== "/api/admin/users") return;
      const {name,roles,login,password} = JSON.parse(options.body);
      fixture.usersSaved.push({name,roles,login,withPassword:Boolean(password)});
      return Response.json({ok:true});
    };
    await tick();
  });
  await page.locator("#sidebar [data-nav=admin]").click();
  for (const login of ["","volunteer-test"]) {
    await page.locator('.admin-roster-toolbar [data-action=edit-user]').click();
    const form = page.locator("#user-form");
    await form.getByLabel("Имя",{exact:true}).fill("Ирина");
    if (login) {
      await form.locator("[name=login]").fill(login);
      await form.locator("[name=password]").fill("local-fixture-credential");
    }
    await form.getByRole("button",{name:"Сохранить участника"}).click();
    await form.waitFor({state:"hidden"});
  }
  assert.deepEqual(await page.evaluate(() => fixture.usersSaved),[
    {name:"Ирина",roles:["volunteer"],login:null,withPassword:false},
    {name:"Ирина",roles:["volunteer"],login:"volunteer-test",withPassword:true}
  ]);
});

test("status list uses concise titles, server assignment rights and the same rows on the board", async t => {
  const page = await workspace(t);
  const title = "Разнести бейджи";
  await page.evaluate(async title => {
    fixture.boot.revision = "list-r2";
    fixture.task = {...fixture.task, title, description:"Инструкции\nПодробности для организаторов", canAssign:true};
    fixture.intercept = url => url.pathname === "/api/tasks" && Response.json({tasks:[
      fixture.task,
      {...fixture.task,id:8,title:"",description:"Дежурить у входа\nПолное описание дежурства",canAssign:false},
      {...fixture.task,id:9,title:"Сдать ключ",status:"done",canAssign:false},
    ]});
    await tick();
  }, title);
  const list = page.locator('.task-board[data-layout="list"]');
  const card = page.locator('[data-open-task="7"]');
  const denied = page.locator('[data-open-task="8"]');
  assert.equal(await card.locator(".board-card-description").textContent(), title);
  assert.equal(await denied.locator(".board-card-description").textContent(), "Дежурить у входа");
  assert.deepEqual(await list.locator(".board-column h2").allTextContents(), ["В очереди", "Выполнено"]);
  const quickAssign = page.locator('.task-row-assign[data-id="7"]');
  assert.equal(await page.locator(".task-row-assign").count(), 1);
  assert.ok(await card.getByText("Нужен исполнитель",{exact:true}).isVisible());
  await quickAssign.focus();
  await page.evaluate(async () => { fixture.task.priority = "high"; fixture.boot.revision = "list-r3"; await tick(); });
  assert.ok(await quickAssign.evaluate(node => node === document.activeElement));
  assert.equal(await card.locator(".task-row-priority").textContent(), "Высокий");
  await page.evaluate(async () => { fixture.task.canAssign = false; fixture.boot.revision = "list-r4"; await tick(); });
  assert.equal(await quickAssign.count(), 0);
  assert.ok(await card.evaluate(node => node === document.activeElement));
  await page.getByRole("button", {name:"Доска", exact:true}).click();
  assert.equal(await page.locator('.task-board[data-layout="board"] .board-column').count(), 4);
  assert.equal(await card.locator(".board-card-description").textContent(), title);
  await page.locator(".board-filter-panel > summary").click();
  await page.locator('[data-board-status="done"]').click();
  assert.deepEqual(await page.locator(".board-card").evaluateAll(rows => rows.map(row => row.dataset.openTask)), ["9"]);
  await page.getByRole("button", {name:"Список", exact:true}).click();
  assert.equal(await list.locator(".board-card").count(), 1);
});

test("queued staffing stays visible to a reader in both layouts and follows assignment on the open task", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.user.roles = ["organizer"];
    fixture.boot.users.push({id:20, name:"Алла Тестовая", roles:["volunteer"]});
    fixture.task.canAssign = false;
    fixture.waiting = {...fixture.task, id:8, assignedBy:1, awaitingAcceptance:true,
      assignments:[{volunteerId:20, acceptedAt:null}]};
    fixture.intercept = url => url.pathname === "/api/tasks" && Response.json({tasks:[
      fixture.task, fixture.waiting,
      {...fixture.task,id:9,blocked:true}, {...fixture.waiting,id:10,blocked:true},
      {...fixture.task,id:11,status:"in_progress"}, {...fixture.task,id:12,status:"done"},
      {...fixture.task,id:13,status:"cancelled"}, {...fixture.task,id:14,claimedBy:20,status:"in_progress"},
    ]});
    fixture.boot.revision = "staffing-r2";
    await tick();
  });
  const row = id => page.locator('.task-row').filter({has:page.locator('[data-open-task="'+id+'"]')});
  const fill = id => row(id).evaluate(node => getComputedStyle(node).backgroundColor);
  for (const layout of ["Список","Доска"]) {
    await page.getByRole("button",{name:layout,exact:true}).click();
    assert.equal(await row(7).getAttribute("data-staffing"), "unassigned");
    assert.equal(await row(8).getAttribute("data-staffing"), "assigned");
    assert.ok(await row(7).getByText("Нужен исполнитель",{exact:true}).isVisible());
    assert.ok(await row(8).getByText("Ждёт принятия",{exact:true}).isVisible());
    assert.ok(await row(8).getByText("Алла Тестовая",{exact:true}).isVisible());
    assert.equal(await page.locator(".task-row-assign").count(), 0);
    assert.notEqual(await fill(7), await fill(8));
    assert.equal(await fill(9), await fill(10));
    assert.notEqual(await fill(9), await fill(7));
    assert.ok(await row(9).getByText("Нужен исполнитель",{exact:true}).isVisible());
    assert.ok(await row(9).getByText("Блокировка",{exact:true}).isVisible());
    for (const id of [11,12,13,14]) assert.equal(await row(id).getByText("Нужен исполнитель").count(), 0);
  }
  await row(7).locator("button").click();
  const detail = page.locator("#task-detail");
  await detail.waitFor();
  assert.equal(await detail.getAttribute("data-staffing"), "unassigned");
  assert.ok(await detail.getByText("Нужен исполнитель",{exact:true}).isVisible());
  await page.evaluate(async () => {
    Object.assign(fixture.task, {assignedBy:1, assignments:fixture.waiting.assignments, awaitingAcceptance:true});
    fixture.boot.revision = "staffing-r3";
    await tick();
  });
  assert.equal(await detail.getAttribute("data-staffing"), "assigned");
  assert.ok(await detail.locator(".task-staffing-label").getByText("Ждёт принятия",{exact:true}).isVisible());
  assert.ok(await detail.getByText("Алла Тестовая",{exact:true}).isVisible());
  assert.equal(await row(7).getAttribute("data-staffing"), "assigned");
  assert.equal(await detail.getByText("Нужен исполнитель").count(), 0);
});

test("hall publication counts unassigned tasks across mixed workflow statuses", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.halls = [
      {...fixture.task, id:7, hallId:11},
      {...fixture.task, id:8, hallId:12, assignedBy:1, awaitingAcceptance:true, assignments:[{volunteerId:20,acceptedAt:null}]},
      {...fixture.task, id:9, hallId:13, status:"done"},
    ].map(hall => ({...hall, groupId:4}));
    fixture.intercept = url => {
      if (url.pathname === "/api/tasks") return Response.json({tasks:fixture.halls});
      const hall = fixture.halls.find(task => url.pathname === "/api/tasks/"+task.id);
      if (hall) return Response.json({...hall, siblings:fixture.halls});
    };
    fixture.boot.revision = "group-staffing-r2";
    await tick();
  });
  const card = page.locator("[data-open-task-group]");
  const label = "Без исполнителя: 1 из 3";
  for (const layout of ["Список","Доска"]) {
    await page.getByRole("button",{name:layout,exact:true}).click();
    assert.equal(await card.getAttribute("data-staffing"), "mixed");
    assert.ok(await card.getByText(label,{exact:true}).isVisible());
  }
  await card.click();
  const halls = page.locator(".task-group-hall");
  await halls.first().waitFor();
  assert.deepEqual(await halls.evaluateAll(rows => rows.map(row => row.dataset.staffing ?? null)), ["unassigned","assigned",null]);
  assert.ok(await page.locator("#modal").getByText(label,{exact:true}).isVisible());
  await page.evaluate(async () => {
    fixture.halls[0].status = "cancelled";
    fixture.boot.revision = "group-staffing-r3";
    await tick();
  });
  assert.equal(await card.getByText(label).count(), 0);
  assert.equal(await page.locator("#modal").getByText("Нужен исполнитель").count(), 0);
});

test("task layout survives navigation and reload, each account starts with its own preference", async t => {
  const page = await workspace(t);
  const board = page.getByRole("button", {name:"Доска", exact:true});
  await board.click();
  await page.locator('[data-nav="volunteers"]').click();
  await page.locator('[data-nav="tasks"][data-scope="all"][data-tagid=""]').first().click();
  assert.equal(await board.getAttribute("aria-pressed"), "true");
  await page.reload();
  await page.locator(".board-card").waitFor();
  assert.equal(await page.locator(".task-board").getAttribute("data-layout"), "board");
  await page.evaluate(async () => {
    fixture.boot.csrf = "second-account";
    fixture.boot.user = {id: 20, name: "Автор", roles: ["organizer"]};
    fixture.boot.users = [fixture.boot.user];
    fixture.boot.revision = "other-user";
    await tick();
  });
  assert.equal(await page.locator(".task-board").getAttribute("data-layout"), "list");
  assert.equal(await page.getByRole("button", {name:"Список", exact:true}).getAttribute("aria-pressed"), "true");
});

test("task display shortcuts and preferences hide fields and empty columns without filtering the queue", async t => {
  const page = await workspace(t);
  const board = page.locator(".task-board");
  const display = page.locator("details.task-display");
  const sort = display.locator("#task-display-sort");
  const hall = display.locator("[data-task-property=hall]");
  const priority = display.locator("[data-task-property=priority]");
  const empty = display.locator("[data-show-empty-columns]");
  const filterCount = page.locator("#board-filter-count");
  const card = page.locator('.board-card[data-open-task="7"]');
  await page.evaluate(async () => {
    fixture.intercept = url => url.pathname === "/api/tasks" && Response.json({tasks:[
      fixture.task, {...fixture.task,id:8,priority:"high"},
    ]});
    fixture.boot.revision = "display-r2"; await tick();
  });
  const ids = () => board.locator(".board-card").evaluateAll(rows => rows.map(row => row.dataset.openTask));
  assert.deepEqual(await ids(), ["8","7"]);
  await card.focus();
  await page.keyboard.press("Control+b");
  assert.equal(await board.getAttribute("data-layout"), "board");
  assert.equal(await board.locator(".board-column").count(), 4);
  await page.keyboard.press("Shift+V");
  await sort.waitFor({timeout:3000});
  await sort.selectOption("oldest");
  await hall.uncheck();
  await priority.uncheck();
  await empty.uncheck();
  assert.deepEqual(await ids(), ["7","8"]);
  assert.equal(await board.locator(".board-column").count(), 1);
  assert.ok(await card.locator(".task-row-location").isHidden());
  assert.ok(await card.locator(".task-row-priority").isHidden());
  assert.ok(await filterCount.isHidden());
  assert.ok(await page.locator("#clear-task-filters").isHidden());
  await page.keyboard.press("Escape");
  assert.ok(!await display.evaluate(menu => menu.open));
  await page.keyboard.press("Meta+b");
  assert.equal(await board.getAttribute("data-layout"), "list");
  assert.ok(await board.locator(".task-list-head").getByText("Холл",{exact:true}).isHidden());
  assert.ok(await board.locator(".task-list-head").getByText("Приоритет",{exact:true}).isHidden());
  await page.locator(".board-filter-panel > summary").click();
  await page.locator("[data-board-status=queued]").click();
  assert.equal(await filterCount.innerText(), "1");
  await page.keyboard.press("Escape");
  await page.locator("#clear-task-filters").click();
  assert.ok(await filterCount.isHidden());
  assert.ok(await card.locator(".task-row-priority").isHidden());

  await page.reload();
  await card.waitFor();
  await display.locator("summary").click();
  assert.equal(await sort.inputValue(), "oldest");
  assert.deepEqual(await Promise.all([hall.isChecked(),priority.isChecked(),empty.isChecked()]), [false,false,false]);
  await page.evaluate(async () => {
    fixture.boot.user = {id:25,name:"Другой менеджер",roles:["manager"]};
    fixture.boot.users = [fixture.boot.user];
    fixture.boot.csrf = "display-account-25"; fixture.boot.revision = "display-r3"; await tick();
  });
  await card.waitFor();
  await display.locator("summary").click();
  assert.equal(await sort.inputValue(), "priority");
  assert.deepEqual(await Promise.all([hall.isChecked(),priority.isChecked(),empty.isChecked()]), [true,true,true]);
  assert.ok(await card.locator(".task-row-location").isVisible());
  assert.ok(await card.locator(".task-row-priority").isVisible());
});

test("keyboard task navigation, preview and creation preserve typing and return to the focused row", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    const queued = fixture.task, next = {...queued,id:8,status:"in_progress"};
    fixture.intercept = url => {
      if (url.pathname === "/api/tasks") return Response.json({tasks:[queued,next]});
      if (url.pathname === "/api/tasks/8") return Response.json(next);
    };
    fixture.boot.revision = "keys-r2"; await tick();
  });
  const first = page.locator('.board-card[data-open-task="7"]');
  const second = page.locator('.board-card[data-open-task="8"]');
  const modal = page.locator("#modal");
  const focused = row => row.evaluate(el => el === document.activeElement);
  await first.focus();
  await page.keyboard.press("ArrowDown");
  assert.ok(await focused(second));
  await page.keyboard.press("ArrowUp");
  assert.ok(await focused(first));
  await page.keyboard.press("j");
  assert.ok(await focused(second));
  await page.keyboard.press("k");
  assert.ok(await focused(first));
  for (const close of ["Space","Escape"]) {
    await page.keyboard.press("Space");
    await modal.locator('#task-detail[data-task-id="7"]').waitFor({timeout:3000});
    await page.keyboard.press(close);
    await modal.waitFor({state:"hidden",timeout:3000});
    await page.waitForFunction(() => document.activeElement?.dataset.openTask === "7");
  }
  await page.keyboard.press("Space");
  await modal.locator("#task-detail").waitFor();
  await page.evaluate(() => new Promise(resolve => {
    const dialog = document.querySelector("#modal");
    dialog.addEventListener("close", resolve, {once:true});
    dialog.close();
    document.querySelector('#task-filters [name="q"]').focus();
  }));
  assert.ok(await focused(page.locator('#task-filters [name="q"]')));
  await second.focus();
  await page.keyboard.press("Enter");
  await modal.locator('#task-detail[data-task-id="8"]').waitFor({timeout:3000});
  await page.keyboard.press("Escape");
  await modal.waitFor({state:"hidden"});

  const search = page.locator('#task-filters [name="q"]');
  await search.focus();
  await page.keyboard.press("c");
  await page.keyboard.press("Shift+V");
  await page.keyboard.press("Control+b");
  await page.keyboard.press("Meta+b");
  assert.equal(await search.inputValue(), "cV");
  assert.ok(await focused(search));
  assert.ok(await modal.isHidden());
  assert.ok(!await page.locator("details.task-display").evaluate(menu => menu.open));
  assert.equal(await page.locator(".task-board").getAttribute("data-layout"), "list");
  await first.focus();
  await page.keyboard.press("c");
  const draft = modal.locator("#create-task-form textarea");
  await draft.waitFor({timeout:3000});
  await draft.focus();
  await page.keyboard.type("c jk");
  await page.keyboard.press("Shift+V");
  await page.keyboard.press("Control+b");
  assert.equal(await draft.inputValue(), "c jkV");
  assert.ok(await focused(draft));
  assert.ok(!await page.locator("details.task-display").evaluate(menu => menu.open));
  assert.equal(await page.locator(".task-board").getAttribute("data-layout"), "list");
});

test("completion reflects tasks in the filtered view and counts cancellations separately", async t => {
  const page = await workspace(t);
  const meter = page.locator("#visible-task-progress progress");
  await page.evaluate(async () => {
    fixture.boot.revision = "progress-r2";
    fixture.items = ["done", "cancelled", "queued", "in_progress"].map((status,i) => ({...fixture.task,id:7+i,status}));
    fixture.intercept = url => url.pathname === "/api/tasks" && Response.json({tasks:fixture.items});
    await tick();
  });
  assert.equal(await meter.getAttribute("value"), "1");
  assert.equal(await meter.getAttribute("max"), "4");
  assert.match(await page.locator("#visible-task-progress").textContent(), /Отменено 1 из 4/);
  await page.locator(".board-filter-panel > summary").click();
  await page.locator('[data-board-status="done"]').click();
  assert.equal(await meter.getAttribute("value"), "1");
  assert.equal(await meter.getAttribute("max"), "1");
  await page.locator('[data-board-status="cancelled"]').click();
  assert.equal(await meter.getAttribute("value"), "0");
  assert.equal(await meter.getAttribute("max"), "1");
  await page.evaluate(async () => {
    fixture.items = [];
    fixture.boot.revision = "progress-empty";
    await tick();
  });
  assert.equal(await meter.count(), 0);
  assert.match(await page.locator("#visible-task-progress").textContent(), /Нет задач для расчёта/);
});

test("board blocker shortcut counts active hall tasks and shares the existing filter", async t => {
  const page = await workspace(t);
  const button = page.locator(".board-summary .attention-filter");
  assert.ok(await button.isHidden());
  await page.evaluate(async () => {
    fixture.boot.revision = "blockers-r2";
    fixture.items = ["queued", "in_progress", "done", "cancelled", "queued"].map((status,i) => ({
      ...fixture.task, id:7+i, status, blocked:i < 4, groupId:i < 2 ? 3 : null, hallId:i < 2 ? 11+i : null,
    }));
    fixture.intercept = url => url.pathname === "/api/tasks" && Response.json({
      tasks:fixture.items.filter(task => !url.searchParams.has("blocked") || task.blocked),
    });
    await tick();
  });
  assert.equal(await button.innerText(), "Блокировки · 2");
  assert.equal(await page.locator("[data-open-task-group]").count(), 1);
  const checkbox = page.locator('#task-filters [name="blocked"]');
  await button.click();
  await page.waitForFunction(() => document.querySelectorAll(".board-card").length === 1);
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  assert.ok(await checkbox.isChecked());
  assert.equal(await page.evaluate(() => fixture.calls.at(-1)), "/api/tasks?scope=all&blocked=1&shift=current");
  await page.getByRole("button", {name:"Доска", exact:true}).click();
  await button.click();
  await page.waitForFunction(() => document.querySelectorAll(".board-card").length === 4);
  assert.equal(await button.getAttribute("aria-pressed"), "false");
  assert.ok(!(await checkbox.isChecked()));
  await page.locator(".board-filter-panel > summary").click();
  await page.locator('[data-board-status="done"]').click();
  assert.ok(await button.isHidden());
  await page.locator('[data-board-status=""]').click();
  await checkbox.check();
  await page.locator(".board-filter-panel > summary").click();
  await page.waitForFunction(() => document.querySelectorAll(".board-card").length === 1);
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  await page.evaluate(async () => {
    fixture.items[0].blocked = fixture.items[1].blocked = false;
    fixture.boot.revision = "blockers-resolved";
    await tick();
  });
  assert.equal(await page.locator(".board-card").count(), 0);
  assert.equal(await button.innerText(), "Блокировки · 0");
  assert.ok(await button.isVisible());
  await page.locator("#clear-task-filters").click();
  await page.waitForFunction(() => document.querySelectorAll(".board-card").length === 4);
  assert.ok(await button.isHidden());
  assert.equal(await button.getAttribute("aria-pressed"), "false");
  assert.ok(!(await checkbox.isChecked()));
  assert.equal(await page.evaluate(() => fixture.calls.at(-1)), "/api/tasks?scope=all&shift=current");
});

test("ring shows the actual fraction through polling and filters and omits the empty indicator", async t => {
  const page = await workspace(t);
  const summary = page.locator("#visible-task-progress");
  const ring = summary.locator(".progress-indicator");
  const meter = summary.getByRole("progressbar", {name:/Выполнение задач в текущей выборке/});
  async function expectFraction(done, total) {
    assert.equal(await meter.getAttribute("aria-valuetext"), `${done} из ${total}`);
    assert.deepEqual(await meter.evaluate(node => [node.value, node.max]), [done, total]);
    const fill = await ring.evaluate(node => getComputedStyle(node, "::before").backgroundImage);
    assert.match(fill, new RegExp(`^conic-gradient\\(.+? ${360 * done / total}deg,`));
  }
  await expectFraction(0, 1);
  await page.evaluate(async () => {
    fixture.boot.revision = "ring-half";
    fixture.intercept = url => url.pathname === "/api/tasks" && Response.json({
      tasks:[fixture.task, {...fixture.task, id:8, status:"done"}],
    });
    await tick();
  });
  await expectFraction(1, 2);
  await page.locator(".board-filter-panel > summary").click();
  await page.locator('[data-board-status="done"]').click();
  await expectFraction(1, 1);
  await page.locator('[data-board-status="cancelled"]').click();
  assert.equal(await ring.count(), 0);
  assert.equal(await meter.count(), 0);
  assert.match(await summary.textContent(), /Нет задач для расчёта/);
});

test("progress shape changes geometry, persists after reload and is scoped to the current account", async t => {
  const page = await workspace(t);
  const shape = page.getByRole("combobox", {name:"Форма индикаторов прогресса"});
  const indicator = page.locator("#visible-task-progress .progress-indicator");
  async function expectShape(value) {
    if (!await shape.isVisible()) await page.locator(".appearance-settings > summary").click();
    assert.equal(await shape.inputValue(), value);
    assert.equal(await page.locator("html").getAttribute("data-progress-style"), value);
    const {width, height} = await indicator.boundingBox();
    assert.ok(height > 0);
    if (value === "ring") assert.equal(width, height);
    else assert.ok(width > height);
    assert.equal(await indicator.getByRole("progressbar").getAttribute("aria-valuetext"), "0 из 1");
  }
  await expectShape("ring");
  await shape.selectOption({label:"Полосы"});
  await expectShape("bar");
  await page.reload();
  await indicator.waitFor();
  await expectShape("bar");
  await page.evaluate(async () => {
    fixture.boot.csrf = "second-account";
    fixture.boot.user = {id:20, name:"Автор", roles:["organizer"]};
    fixture.boot.users = [fixture.boot.user];
    fixture.boot.revision = "ring-other-account";
    await tick();
  });
  await expectShape("ring");
});

async function teamWorkspace(t) {
  const page = await workspace(t);
  await page.evaluate(async () => {
    const f = fixture;
    f.people = [[20,"Аня",1],[21,"Лена",1],[22,"Борис",2],[23,"Игорь",2]].map(([id,name,managerId]) =>
      ({id,name,managerId,roles:["volunteer"],available:true,active:true}));
    f.boot.users = [f.boot.user, ...f.people];
    f.boot.revision = "team-start";
    f.task = {...f.task,title:"Регистрация",status:"in_progress",assignedBy:1,canReassign:true,generation:4,
      assignments:[{volunteerId:20,acceptedAt:"today"},{volunteerId:22,acceptedAt:null}]};
    f.targets = [
      {id:8,title:"Проверка зала",status:"queued",canAssign:true,generation:2},
      {id:9,title:"Уже назначен",status:"in_progress",canReassign:true,generation:1,assignments:[{volunteerId:20}]},
      {id:10,title:"Чужой холл",status:"queued",canAssign:false,generation:8},
    ];
    f.writes = [];
    f.intercept = async (url, opts) => {
      if (opts.method === "POST") {
        f.writes.push({path:url.pathname, body:JSON.parse(opts.body), key:opts.headers["Idempotency-Key"]});
        return f.save(f.writes.at(-1));
      }
      if (url.pathname === "/api/tasks") return Response.json({tasks:[f.task,...f.targets]});
      if (url.pathname === "/api/tasks/7") return Response.json(f.task);
      const target = f.targets.find(task => url.pathname === "/api/tasks/" + task.id);
      if (target) return Response.json(target);
      if (url.pathname === "/api/volunteers") return Response.json({volunteers:f.people.map(p => ({...p,
        tasks:[f.task,...f.targets].filter(task => task.assignments?.some(a => a.volunteerId === p.id))}))});
    };
    await tick();
  });
  return page;
}

test("team editor preserves current assignments outside the pool and retries the same reviewed change once", async t => {
  const page = await teamWorkspace(t);
  await page.evaluate(() => {
    fixture.save = ({body}) => {
      if (fixture.writes.length === 1) throw new TypeError("Ответ потерян");
      fixture.task.generation++;
      fixture.task.assignments = body.volunteerIds.map(volunteerId => ({volunteerId}));
      if (!body.volunteerIds.length) Object.assign(fixture.task,{canReassign:false,assignedBy:null,status:"queued"});
      return Response.json(fixture.task);
    };
  });
  await page.locator('[data-open-task="7"]').click();
  const edit = page.getByRole("button", {name:"Изменить исполнителей"});
  await edit.click();
  const form = page.locator("#team-editor-form");
  const member = id => form.locator('[name="volunteerIds"][value="'+id+'"]');
  assert.ok(await member(22).isChecked());
  assert.equal(await member(23).count(), 0);
  assert.equal(await form.locator('[data-team-name="аня"]').getAttribute("data-capacity"), "busy");
  assert.equal(await form.locator('[data-team-name="лена"]').getAttribute("data-capacity"), "free");
  assert.equal(await form.locator('[data-team-name="борис"]').getAttribute("data-capacity"), "unknown");
  assert.match(await form.locator('[data-team-name="борис"]').textContent(), /вне вашего пула/);
  assert.ok(await form.getByRole("button",{name:"Сохранить состав"}).isDisabled());
  await member(20).uncheck();
  await member(21).check();
  await form.getByRole("button",{name:"Сохранить состав"}).click();
  await form.getByRole("alert").getByText("Ответ потерян").waitFor();
  assert.ok(await member(20).isDisabled());
  await form.getByRole("button",{name:"Повторить отправку"}).click();
  await page.locator("#task-detail").waitFor();
  const writes = await page.evaluate(() => fixture.writes);
  assert.equal(writes.length, 2);
  assert.ok(writes[0].key);
  assert.deepEqual(writes[0], writes[1]);
  assert.equal(writes[0].path, "/api/tasks/7/reassign");
  assert.deepEqual(writes[0].body.volunteerIds.slice().sort(), [21,22]);
  assert.equal(writes[0].body.generation, 4);
  await edit.click();
  await member(21).uncheck();
  await member(22).uncheck();
  assert.ok(await form.getByRole("button",{name:"Снять всех и вернуть в очередь"}).isEnabled());
  await page.keyboard.press("Escape");
  await page.locator("#task-detail").waitFor();
  assert.equal(await page.evaluate(() => fixture.writes.length), 2);
  await edit.click();
  await member(21).uncheck();
  await member(22).uncheck();
  await form.getByRole("button",{name:"Снять всех и вернуть в очередь"}).click();
  await page.locator("#task-detail").waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.writes.at(-1).body), {volunteerIds:[],generation:5});
  assert.equal(await edit.count(), 0);
});

test("late team save leaves a subsequently opened task on screen", async t => {
  const page = await teamWorkspace(t);
  await page.evaluate(() => {
    fixture.save = () => new Promise(resolve => {
      fixture.release = () => resolve(Response.json(fixture.task));
    });
  });
  await page.locator('[data-open-task="7"]').click();
  await page.getByRole("button", {name:"Изменить исполнителей"}).click();
  const form = page.locator("#team-editor-form");
  await form.locator('[name="volunteerIds"][value="21"]').check();
  await form.getByRole("button",{name:"Сохранить состав"}).click();
  await page.waitForFunction(() => fixture.release);
  await form.getByRole("button",{name:"Закрыть"}).click();
  await page.locator('#modal [data-action="close-modal"]').click();
  await page.locator('[data-open-task="8"]').click();
  await page.locator('#task-detail[data-task-id="8"]').waitFor();
  await page.evaluate(async () => { fixture.release(); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.ok(await page.locator('#task-detail[data-task-id="8"]').isVisible());
  assert.equal(await page.evaluate(() => fixture.writes.length), 1);
});

test("transfer sends both reviewed generations and requires a fresh choice after a conflict", async t => {
  const page = await teamWorkspace(t);
  await page.evaluate(() => {
    fixture.save = () => {
      if (fixture.writes.length === 1) {
        fixture.targets[0].generation++;
        return Response.json({error:"Целевая задача изменилась"}, {status:409});
      }
      const person = fixture.task.assignments.shift();
      fixture.targets[0].assignments = [person];
      fixture.task.generation++;
      return Response.json({source:fixture.task, target:fixture.targets[0]});
    };
  });
  await page.locator('[data-nav="volunteers"]').click();
  await page.getByRole("button",{name:"По задачам",exact:true}).click();
  const group = id => page.locator('[data-team-id="'+id+'"]');
  await group(7).getByRole("button",{name:"Перевести на другую задачу: Аня"}).click();
  const form = page.locator("#team-editor-form");
  const target = form.getByRole("combobox",{name:"Новая задача"});
  await target.waitFor();
  assert.deepEqual(await target.locator("option").evaluateAll(options => options.map(o => o.value)), ["","8"]);
  await target.selectOption("8");
  const submit = form.getByRole("button",{name:"Перевести",exact:true});
  await submit.click();
  await form.getByRole("alert").getByText(/Целевая задача изменилась/).waitFor();
  assert.ok(await submit.isDisabled());
  assert.equal(await target.inputValue(), "");
  await target.selectOption("8");
  await submit.click();
  await form.waitFor({state:"hidden"});
  await group(8).getByRole("heading",{name:"Аня"}).waitFor();
  const writes = await page.evaluate(() => fixture.writes);
  assert.deepEqual(writes.map(w => w.path), Array(2).fill("/api/tasks/7/transfer"));
  assert.deepEqual(writes.map(w => w.body), [2,3].map(targetGeneration => ({volunteerId:20,targetTaskId:8,generation:4,targetGeneration})));
  assert.notEqual(writes[0].key, writes[1].key);
  assert.equal(await group(7).getByRole("heading",{name:"Аня"}).count(), 0);
});

test("team editor drops obsolete drafts on a new generation and closes when an owner loses access", async t => {
  const page = await teamWorkspace(t);
  await page.locator('[data-open-task="7"]').click();
  await page.getByRole("button", {name:"Изменить исполнителей"}).click();
  const form = page.locator("#team-editor-form");
  const extra = form.locator('[name="volunteerIds"][value="21"]');
  await extra.check();
  await page.evaluate(async () => {
    fixture.task.generation++;
    fixture.task.assignments.pop();
    fixture.boot.revision = "roster-changed";
    await tick();
  });
  assert.ok(!(await extra.isChecked()));
  assert.equal(await form.locator('[name="volunteerIds"][value="22"]').count(), 0);
  assert.ok(await form.getByRole("button",{name:"Сохранить состав"}).isDisabled());
  await page.evaluate(async () => {
    fixture.task.canReassign = false;
    fixture.boot.revision = "team-revoked";
    await tick();
  });
  assert.equal(await form.count(), 0);
  assert.equal(await page.getByRole("button", {name:"Изменить исполнителей"}).count(), 0);
  assert.deepEqual(await page.evaluate(() => fixture.writes), []);
});

test("dispatcher follows hall replies while the tracker revision stays unchanged", async t => {
  const page = await workspace(t);
  const nav = page.locator('[data-nav="checks"]');
  assert.equal(await nav.count(), 0);
  await page.evaluate(async () => {
    fixture.boot.hallChecksEnabled = true;
    fixture.boot.revision = "r2";
    fixture.checks = [{id:9, title:"Готовность к пробному туру", state:"ENABLED",
      halls:["ready", "ready", "wait", "fail", "pending", "noticed", "comment"].map((status,i) => ({
        name:"Зал " + (i + 1), status, answer:status === "comment" ? "<b>Нужен кабель</b>" : null,
      }))}];
    await tick();
  });
  assert.ok(!(await page.evaluate(() => fixture.calls)).includes("/api/hall-checks"));
  await nav.click();
  const summary = page.locator("[data-check-id='9'] .hall-check-summary");
  await summary.waitFor();
  assert.equal(await summary.textContent(), "Готовы 2 из 7 · Ждём ответа от 2 · Нужны уточнения: 3");
  assert.equal(await page.locator("[data-status=comment] p").textContent(), "<b>Нужен кабель</b>");
  assert.equal(await page.locator("[data-status=comment] b").count(), 0);
  const filter = page.locator("#hall-check-filter");
  await filter.selectOption("pending");
  const rows = page.locator(".hall-check-row");
  assert.deepEqual(await rows.locator("strong").allTextContents(), ["Зал 5","Зал 6"]);
  await page.evaluate(async () => {
    fixture.checks[0].halls[4].status = "ready";
    fixture.calls = [];
    await tick();
  });
  assert.deepEqual(await page.evaluate(() => fixture.calls), ["/api/bootstrap?since=r2", "/api/hall-checks"]);
  assert.equal(await filter.inputValue(), "pending");
  assert.deepEqual(await rows.locator("strong").allTextContents(), ["Зал 6"]);
  assert.match(await summary.textContent(), /Готовы 3 из 7 · Ждём ответа от 1/);
  await page.locator("[data-check-id='9'] summary").click();
  await page.evaluate(async () => { fixture.checks[0].state = "FINALIZED"; await tick(); });
  assert.equal(await page.locator("[data-check-id='9']").getAttribute("open"), null);
  assert.ok(await page.locator("[data-check-id='9'] summary").evaluate(el => el === document.activeElement));
  assert.match(await page.locator("[data-check-id='9'] summary").textContent(), /Завершена/);
});

test("dispatcher can distinguish empty source from unavailable and loses access on logout or scope change", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.hallChecksEnabled = true;
    fixture.boot.revision = "r2";
    await tick();
  });
  await page.locator('[data-nav="checks"]').click();
  await page.getByRole("heading", {name:"Проверок пока нет"}).waitFor();
  await page.evaluate(async () => {
    fixture.intercept = url => url.pathname === "/api/hall-checks" && Response.json({error:"offline"}, {status:503});
    await tick();
  });
  assert.ok(await page.locator("#hall-checks-error").isVisible());
  assert.ok(await page.getByText("Проверок пока нет").isHidden());
  await page.evaluate(() => { fixture.intercept = null; });
  await page.getByRole("button", {name:"Повторить"}).click();
  await page.getByRole("heading", {name:"Проверок пока нет"}).waitFor();
  assert.ok(await page.locator("#hall-checks-error").isHidden());
  await page.evaluate(async () => {
    fixture.boot.hallChecksEnabled = false;
    fixture.boot.revision = "r3";
    fixture.calls = [];
    await tick();
  });
  await page.locator(".board-card").waitFor();
  assert.equal(await page.locator('[data-nav="checks"]').count(), 0);
  assert.ok(!(await page.evaluate(() => fixture.calls)).includes("/api/hall-checks"));
});

test("idle board and detail use one conditional request per tick, including Telegram status changes", async t => {
  const page = await workspace(t);
  const poll = () => page.evaluate(async () => { fixture.calls = []; await tick(); return fixture.calls; });
  assert.deepEqual(await poll(), ["/api/bootstrap?since=r1"]);
  await page.locator(".board-card").click();
  await page.locator("#task-detail").waitFor();
  assert.deepEqual(await poll(), ["/api/bootstrap?since=r1"]);
  await page.evaluate(() => { fixture.boot.telegram.configured = true; });
  assert.deepEqual(await poll(), ["/api/bootstrap?since=r1"]);
  assert.ok(await page.locator("#telegram-status").isHidden());

  await page.evaluate(() => {
    fixture.boot.revision = "r2";
    fixture.task.description = "Изменённая задача";
  });
  assert.deepEqual(await poll(), ["/api/bootstrap?since=r1", "/api/tasks?scope=all&shift=current", "/api/tasks/7"]);
  assert.equal(await page.locator("#task-detail .detail-description").textContent(), "Изменённая задача");
  assert.deepEqual(await poll(), ["/api/bootstrap?since=r2"]);
});

test("open hall summary tracks independent outcomes and preserves navigation across polls", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.revision = "r2";
    fixture.boot.tags = [{id: 11, kind: "hall", name: "Холл А"}, {id: 12, kind: "hall", name: "Холл Б"}];
    fixture.halls = [11, 12].map((hallId, i) => ({...fixture.task, id: 7 + i, groupId: 3, hallId}));
    fixture.intercept = url => {
      if (url.pathname === "/api/tasks") return Response.json({tasks: fixture.halls});
      const task = fixture.halls.find(hall => url.pathname === "/api/tasks/" + hall.id);
      if (task) return Response.json({...task, siblings: fixture.halls});
    };
    await tick();
  });
  const card = page.locator("[data-open-task-group]");
  for (const meter of [page.locator("#visible-task-progress progress"), card.locator("progress")]) {
    assert.equal(await meter.getAttribute("value"), "0");
    assert.equal(await meter.getAttribute("max"), "2");
  }
  assert.equal(await page.locator("#task-count").textContent(), "Задач: 2 · Строк: 1");
  assert.equal(await page.locator(".board-column-header .board-count").textContent(), "1");
  await page.getByRole("button", {name:"Доска", exact:true}).click();
  assert.equal(await page.locator("#task-count").textContent(), "Задач: 2 · Карточек: 1");
  await card.click();
  const rows = page.locator(".task-group-hall");
  await rows.first().waitFor();
  assert.deepEqual(await rows.locator(".status").allTextContents(), ["В очереди", "В очереди"]);
  await rows.last().focus();
  const poll = () => page.evaluate(async () => { fixture.calls = []; await tick(); return fixture.calls; });
  await page.evaluate(() => {
    fixture.halls[0].status = "done";
    fixture.halls[1].status = "cancelled";
    fixture.boot.revision = "r3";
  });
  assert.deepEqual(await poll(), ["/api/bootstrap?since=r2", "/api/tasks?scope=all&shift=current", "/api/tasks/8"]);
  assert.deepEqual(await rows.locator(".status").allTextContents(), ["Выполнена", "Отменена"]);
  for (const summary of [page.locator("#visible-task-progress"), card, page.locator("#modal")]) {
    assert.match(await summary.textContent(), /Выполнено 1 из 2/);
    assert.match(await summary.textContent(), /Отменено 1 из 2/);
    assert.equal(await summary.locator("progress").getAttribute("value"), "1");
    assert.equal(await summary.locator("progress").getAttribute("max"), "2");
  }
  assert.ok(await rows.last().evaluate(node => document.activeElement === node));
  assert.deepEqual(await poll(), ["/api/bootstrap?since=r3"]);

  // Hold a group refresh while opening its representative hall, which uses the very same URL.
  await page.evaluate(() => {
    fixture.boot.revision = "r4";
    const handler = fixture.intercept;
    fixture.intercept = url => {
      if (url.pathname !== "/api/tasks/8") return handler(url);
      fixture.intercept = handler;
      return new Promise(resolve => { fixture.release = () => resolve(handler(url)); });
    };
    fixture.pending = tick();
  });
  await page.waitForFunction(() => fixture.release);
  await rows.last().click();
  await page.locator('#task-detail[data-task-id="8"]').waitFor();
  await page.evaluate(async () => { fixture.release(); await fixture.pending; });
  assert.ok(await page.locator('#task-detail[data-task-id="8"]').isVisible());
  await page.locator('[data-action="back-to-task-group"]').click();
  await rows.first().waitFor();
  assert.deepEqual(await rows.locator(".status").allTextContents(), ["Выполнена", "Отменена"]);
});

test("a failed refresh is retried and an open notifications page updates without navigation", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.revision = "r2";
    fixture.intercept = url => url.pathname === "/api/tasks" && Response.json({error: "retry"}, {status: 503});
    await tick();
  });
  assert.ok(await page.locator("#connection.offline").count());
  await page.evaluate(async () => {
    fixture.calls = [];
    fixture.intercept = null;
    fixture.task.description = "Восстановлено";
    await tick();
  });
  assert.equal(await page.locator(".board-card-description").textContent(), "Восстановлено");
  assert.ok((await page.evaluate(() => fixture.calls)).includes("/api/tasks?scope=all&shift=current"));
  await page.locator("#notification-button").click();
  await page.evaluate(async () => {
    fixture.boot.revision = "r3";
    fixture.boot.notifications.push({text: "Новое уведомление"});
    await tick();
  });
  assert.equal(await page.locator(".notification-list p").textContent(), "Новое уведомление");
});

test("response from an earlier visit is discarded, and changed questions preserve an unsent reply", async t => {
  const page = await workspace(t);
  await page.evaluate(() => {
    fixture.intercept = url => {
      if (url.pathname !== "/api/questions") return;
      fixture.intercept = null;
      return new Promise(resolve => {
        fixture.release = () => resolve(Response.json({questions: [{id: 5, body: "Устаревший ответ"}]}));
      });
    };
  });
  const incoming = page.locator('[data-nav="questions"][data-box="incoming"]');
  await incoming.click();
  await page.waitForFunction(() => fixture.release);
  await page.locator('[data-nav="tasks"][data-scope="all"]').click();
  await incoming.click();
  await page.locator(".reply-form").waitFor();
  await page.evaluate(async () => { fixture.release(); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(await page.locator(".message-body").textContent(), "Первый вопрос");

  await page.locator(".reply-form textarea").fill("Черновик");
  await page.evaluate(async () => {
    fixture.boot.revision = "r2";
    fixture.questions[0].body = "Изменённый вопрос";
    await tick();
  });
  assert.equal(await page.locator(".reply-form textarea").inputValue(), "Черновик");
  assert.equal(await page.locator(".message-body").textContent(), "Первый вопрос");
  assert.deepEqual(await page.evaluate(async () => {
    fixture.calls = [];
    await tick(); await tick();
    return fixture.calls;
  }), ["/api/bootstrap?since=r2", "/api/bootstrap?since=r2"]);
  await page.evaluate(() => {
    fixture.intercept = url => url.pathname === "/api/questions/5/reply" && Response.json({ok:true});
  });
  await page.locator(".reply-form button[type=submit]").click();
  await page.waitForFunction(() => document.querySelector(".message-body").textContent === "Изменённый вопрос");
  assert.equal(await page.locator(".reply-form textarea").inputValue(), "");

});

test("editing a task defers only its detail fetch until the editor is dismissed", async t => {
  const page = await workspace(t);
  await page.locator(".board-card").click();
  await page.locator("[data-task-section=new-question] > summary").click();
  await page.locator("#new-question-form textarea").fill("Вопрос в работе");
  await page.evaluate(async () => {
    fixture.boot.revision = "r2";
    fixture.task.description = "Обновление с сервера";
    fixture.calls = [];
    await tick(); await tick(); await tick();
  });
  assert.deepEqual(await page.evaluate(() => fixture.calls), ["/api/bootstrap?since=r1", "/api/tasks?scope=all&shift=current",
    "/api/bootstrap?since=r2", "/api/bootstrap?since=r2"]);
  assert.equal(await page.locator("#new-question-form textarea").inputValue(), "Вопрос в работе");
  await page.locator('[data-action="close-modal"]').click();
  await page.locator(".board-card").click();
  assert.equal(await page.locator("#task-detail .detail-description").textContent(), "Обновление с сервера");
});
test("a new login in a second tab resets the old account's page and open detail", async t => {
  const page = await workspace(t);
  await page.locator(".board-card").click();
  await page.locator("#task-detail").waitFor();
  await page.evaluate(async () => {
    fixture.boot.csrf = "session-b";
    fixture.boot.revision = "account-b-r1";
    fixture.boot.user = {id: 2, name: "Другой участник", roles: ["organizer"]};
    fixture.boot.users = [fixture.boot.user];
    fixture.task.description = "Другая задача";
    await tick();
  });
  assert.ok(await page.locator("#modal").isHidden());
  assert.equal(await page.locator(".profile-name").textContent(), "Другой участник");
  assert.equal(await page.locator(".board-card-description").textContent(), "Другая задача");
  assert.equal(await page.locator('[data-nav="volunteers"]').count(), 0);
});

test("external Telegram mode explains paused delivery and disables local invitation links", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.telegram = {configured: false, mode: "external", deliveryPausedReason: "Ожидается интеграция с внешним ботом."};
    await tick();
  });
  assert.equal(await page.locator("#telegram-status").textContent(), "Ожидается интеграция с внешним ботом.");
  await page.locator('[data-nav="volunteers"]').click();
  assert.ok(await page.locator("[data-telegram-link]").isDisabled());
  await page.locator('[data-nav="deliveries"]').click();
  assert.equal(await page.locator("#telegram-status").textContent(), "Ожидается интеграция с внешним ботом.");
  await page.locator('[data-nav="volunteers"]').click();
  await page.evaluate(async () => {
    fixture.boot.telegram = {configured:true, mode:"external", deliveryPausedReason:null};
    await tick();
  });
  assert.ok(await page.locator("#telegram-status").isHidden());
  assert.ok(await page.locator("[data-telegram-link]").isEnabled());
});

test("check author finds a hall's work orders after its reply changes and sees who completed one", async t => {
  const page = await workspace(t);
  const source = "Проверка Shemplo #tid9 · зал A";
  await page.evaluate(async source => {
    fixture.boot.user.roles = ["organizer"];
    fixture.boot.users.push({id:42, name:"Ирина", roles:["volunteer"]});
    fixture.boot.hallChecksEnabled = true;
    fixture.boot.revision = "r2";
    fixture.checks = [{id:9, title:"Готовность", state:"ENABLED", halls:[{name:"A", status:"ready", answer:"✅ OK"}]}];
    fixture.task.description = "Заменить проектор\n\n" + source;
    fixture.intercept = url => {
      if (url.pathname === "/api/tasks") return Response.json({tasks:[fixture.task,
        {...fixture.task, id:8, description:fixture.task.description + "A"},
        {...fixture.task, id:9, description:"Комментарий о " + source},
        {...fixture.task, id:10, description:"Принести кабель\n\n" + source},
      ]});
    };
    await tick();
  }, source);
  await page.locator('[data-nav="checks"]').click();
  assert.equal(await page.locator("[data-action=check-followup]").count(), 0);
  await page.getByRole("button", {name:"Найти поручения"}).click();
  await page.locator('.board-card[data-open-task="7"]').waitFor();
  assert.deepEqual(await page.locator(".board-card").evaluateAll(rows => rows.map(row => row.dataset.openTask)), ["10","7"]);
  const sourceSearch = await page.evaluate(() => fixture.calls.findLast(path => path.startsWith("/api/tasks?") && path.includes("q=")));
  assert.ok(sourceSearch);
  assert.equal(new URL(sourceSearch,"http://127.0.0.1").searchParams.has("shift"),false);
  await page.locator('.board-card[data-open-task="7"]').click();
  await page.locator("#task-detail").waitFor();
  assert.equal(await page.locator("#task-completion").count(), 0);
  await page.evaluate(async () => {
    fixture.task.status = "done";
    fixture.task.history = [{event:"Задача выполнена", actorId:42, createdAt:"2026-12-03T08:52:30Z"}];
    fixture.boot.revision = "r3";
    await tick();
  });
  assert.match(await page.locator("#task-completion").textContent(), /Ирина/);
  assert.ok(await page.locator('#task-detail .status.done').isVisible());
  await page.locator('#modal [data-action="close-modal"]').click();
  await page.locator('#task-filters [name="q"]').fill("Проверка");
  await page.locator('.board-card[data-open-task="8"]').waitFor();
});

test("late invitation response cannot open a dialog or expose its link after an account switch", async t => {
  const page = await workspace(t);
  await page.locator('[data-nav="volunteers"]').click();
  await page.evaluate(() => {
    fixture.intercept = url => url.pathname.endsWith("/link") && new Promise(resolve => {
      fixture.release = () => resolve(Response.json({url: "https://t.me/fixture_bot?start=fake-one-use"}));
    });
  });
  const menu = page.locator("details.volunteer-actions").first();
  assert.ok(await menu.locator("[data-telegram-link]").isHidden());
  await menu.locator("summary").click();
  const link = menu.locator("[data-telegram-link]");
  await link.focus();
  await page.evaluate(async () => {
    fixture.boot.users.push({id:42,name:"Участник",roles:["volunteer"]});
    fixture.boot.revision = "pool-update";
    await tick();
  });
  assert.ok(await link.evaluate(button => button === document.activeElement));
  await link.click();
  await page.waitForFunction(() => fixture.release);
  await page.evaluate(async () => {
    fixture.boot.csrf = "session-b";
    fixture.boot.revision = "account-b-r1";
    fixture.boot.user = {id: 2, name: "Другой участник", roles: ["organizer"]};
    fixture.boot.users = [fixture.boot.user];
    await tick();
  });
  await page.locator(".board-card").click();
  await page.locator("#task-detail").waitFor();
  await page.evaluate(async () => { fixture.release(); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(await page.locator("#modal").getAttribute("data-kind"), "task");
  assert.equal(await page.locator('a[href*="fake-one-use"]').count(), 0);
  assert.ok(await page.locator("#toast").isHidden());
});

test("remote directory and access changes update an open board without replacing its editor or filters", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.revision = "r2";
    fixture.boot.user.homeHallId = 1;
    fixture.boot.tags = [{id:1, name:"Левый", kind:"hall"}, {id:2, name:"Правый", kind:"hall"}];
    await tick();
  });
  await page.locator('[data-nav-group="halls"] > summary').click();
  await page.locator('[data-nav="tasks"][data-hallid="2"]').click();
  const search = page.locator('#task-filters [name="q"]');
  await search.fill("Дежурство");
  await page.locator(".board-filter-panel > summary").click();
  await page.locator('#task-filters [name=tagIds][value="2"]').check();
  await page.locator(".board-create-desktop").click();
  await page.locator("#create-task-form textarea").fill("Черновик публикации");
  assert.ok(await page.locator("#board-read-only").isVisible());
  await page.evaluate(async () => {
    fixture.boot.tags[1].name = "Большой холл";
    fixture.boot.tags.push({id:3, name:"Сцена", kind:"direction"});
    fixture.boot.settings.crossHall = true;
    fixture.boot.revision = "r3";
    await tick();
  });
  assert.equal(await page.locator(".board-title").textContent(), "Большой холл");
  assert.equal(await page.locator('[data-nav="tasks"][data-hallid="2"]').textContent(), "Большой холл");
  assert.equal(await page.locator('#task-filters [name=tagIds][value="3"]').count(), 1);
  assert.ok(await page.locator('#task-filters [name=tagIds][value="2"]').isChecked());
  assert.equal(await search.inputValue(), "Дежурство");
  assert.ok(await page.locator("#board-read-only").isHidden());
  assert.equal(await page.locator("#create-task-form textarea").inputValue(), "Черновик публикации");
});

test("late 401 from a previous login leaves the new session active, and current expiry returns to login", async t => {
  const page = await workspace(t);
  await page.evaluate(() => {
    fixture.intercept = url => {
      if (url.pathname === "/api/deliveries") return new Promise(resolve => {
        fixture.release = () => resolve(Response.json({error:"Истекла старая сессия"}, {status:401}));
      });
      if (url.pathname === "/api/logout") return Response.json({ok:true});
      if (url.pathname === "/api/login") {
        fixture.boot.csrf = "fresh-session";
        fixture.boot.revision = "fresh-r1";
        fixture.boot.user.name = "Новый вход";
        return Response.json({user:fixture.boot.user, csrf:fixture.boot.csrf});
      }
    };
  });
  await page.locator('[data-nav="deliveries"]').click();
  await page.waitForFunction(() => fixture.release);
  await page.locator('.topbar [data-action="logout"]').click();
  await page.locator('#login-form [name="login"]').fill("synthetic-login");
  await page.locator('#login-form [name="password"]').fill("fixture-password");
  await page.locator("#login-form button").click();
  await page.locator(".board-card").waitFor();
  await page.evaluate(async () => { fixture.release(); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(await page.locator(".profile-name").textContent(), "Новый вход");
  assert.ok(await page.locator("#toast").isHidden());

  await page.evaluate(async () => {
    fixture.intercept = () => Response.json({error:"Истекла текущая сессия"}, {status:401});
    await tick();
  });
  assert.ok(await page.locator("#login-form").isVisible());
});

test("turning a hall check into a task requires a destination and preserves its source", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.hallChecksEnabled = true;
    fixture.boot.tags = [{id: 42, kind: "hall", name: "Технический штаб"}];
    fixture.boot.revision = "r2";
    fixture.checks = [{id: 14, title: "Проекторы готовы?", state: "ENABLED",
      halls: [{name: "B", status: "comment", answer: "Нет изображения на экране"}]}];
    fixture.writes = [];
    fixture.intercept = (url, options) => {
      if (options?.method !== "POST") return;
      const body = JSON.parse(options.body);
      fixture.writes.push({path: url.pathname, body, key: options.headers["Idempotency-Key"]});
      if (fixture.writes.length === 1) throw new TypeError("Локальная имитация потери ответа");
      return Response.json({tasks: [{id: 7}]});
    };
    await tick();
  });
  await page.locator('[data-nav="checks"]').click();
  const followup = page.locator('[data-action="check-followup"]');
  await followup.click();
  const form = page.locator("#create-task-form");
  assert.match(await form.textContent(), /Нет изображения на экране/);
  await form.getByRole("button", {name: "Отмена"}).click();
  assert.equal(await page.evaluate(() => fixture.writes.length), 0);
  await followup.click();

  await form.locator("textarea").fill("Принести проектор в B");
  const destination = form.locator("[name=checkDestination]");
  assert.equal(await destination.inputValue(), "");
  await form.getByRole("button", {name: "Опубликовать"}).click();
  assert.equal(await page.evaluate(() => fixture.writes.length), 0);
  await destination.selectOption("42");
  await form.getByRole("button", {name: "Опубликовать"}).click();
  await page.getByText("Локальная имитация потери ответа").waitFor();
  await form.getByRole("button", {name: "Опубликовать"}).click();
  await page.locator("#task-detail").waitFor();
  const writes = await page.evaluate(() => fixture.writes);
  assert.equal(writes.length, 2);
  assert.ok(writes[0].key);
  assert.deepEqual(writes[1], writes[0]);
  assert.equal(writes[0].path, "/api/tasks");
  assert.deepEqual(writes[0].body.hallIds, [42]);
  assert.equal(writes[0].body.allHalls, false);
  assert.equal(writes[0].body.description, "Принести проектор в B\n\nПроверка Shemplo #tid14 · зал B");
});

test("NEERC preview discards late results and applies the reviewed paste once", async t => {
  const page = await workspace(t);
  const admin = page.getByRole("button", {name: "Администрирование"});
  assert.equal(await admin.count(), 0);
  await page.evaluate(async () => {
    fixture.boot.user.roles = ["admin"];
    fixture.boot.users.push({id: 2, name: "Действующий менеджер", roles: ["manager"], active: true},
      {id: 3, name: "Отключённый менеджер", roles: ["manager"], active: false});
    fixture.boot.revision = "r2";
    fixture.writes = [];
    fixture.intercept = (url, options) => {
      if (!url.pathname.startsWith("/api/admin/neerc/")) return;
      const body = JSON.parse(options.body);
      const response = {added: 1, existing: 0, skipped: 0,
        rows: [{name: body.tsv, externalId: 99, status: "new"}]};
      if (url.pathname.endsWith("/preview")) {
        if (body.tsv === "Первая таблица") return new Promise(resolve => {
          fixture.releasePreview = () => resolve(Response.json(response));
        });
        return Response.json(response);
      }
      if (fixture.rejectNextImport) {
        fixture.rejectNextImport = false;
        return Response.json({error: "Состав изменился. Обновите предпросмотр."}, {status: 409});
      }
      fixture.writes.push(body);
      return new Promise(resolve => {
        fixture.releaseImport = () => {
          fixture.boot.users.push({id: 4, name: body.tsv, roles: ["volunteer"], managerId: body.managerId});
          fixture.boot.revision = "r3";
          resolve(Response.json(response));
        };
      });
    };
    await tick();
  });
  await admin.click();
  const open = page.getByRole("button", {name: "Импорт из NEERC"});
  await open.click({timeout: 2000});
  await page.setViewportSize({width: 390, height: 844});
  const paste = page.getByLabel("Таблица из NEERC", {exact: true});
  const preview = page.getByRole("button", {name: "Предпросмотр", exact: true});
  const results = page.getByRole("region", {name: "Предпросмотр волонтёров"});
  const manager = page.getByLabel("Менеджер для новых волонтёров", {exact: true});
  const apply = page.getByRole("button", {name: "Применить импорт"});
  await paste.fill("Первая таблица");
  await preview.click();
  await page.waitForFunction(() => fixture.releasePreview);
  await paste.fill("Исправленная таблица");
  await preview.click();
  await results.getByText("Исправленная таблица", {exact: true}).waitFor();
  await page.evaluate(() => fixture.releasePreview());
  assert.equal(await results.getByText("Первая таблица").count(), 0);
  assert.ok(await apply.isDisabled());
  await manager.selectOption("2");
  assert.equal(await manager.locator('option[value="3"]').count(), 0);
  await paste.fill("<b>Волонтёр</b>");
  assert.ok(await results.isHidden());
  await preview.click();
  await results.getByText("<b>Волонтёр</b>", {exact: true}).waitFor();
  assert.equal(await results.locator("b").count(), 0);
  await manager.selectOption("2");
  await page.evaluate(() => { fixture.rejectNextImport = true; });
  await apply.click();
  await page.getByRole("alert").getByText("Состав изменился. Обновите предпросмотр.").waitFor();
  assert.ok(await results.isHidden());
  await preview.click();
  await results.waitFor();
  assert.ok(await results.evaluate(node => node.scrollWidth <= node.clientWidth));
  await apply.click();
  await page.waitForFunction(() => fixture.releaseImport);
  assert.ok(await apply.isDisabled());
  await apply.evaluate(button => button.form.requestSubmit());
  assert.deepEqual(await page.evaluate(() => fixture.writes), [{tsv: "<b>Волонтёр</b>", managerId: 2, expectedNewIds: [99]}]);
  await page.evaluate(() => fixture.releaseImport());
  const card = page.locator(".admin-user").filter({hasText: "<b>Волонтёр</b>"});
  await card.waitFor();
  assert.match(await card.textContent(), /Действующий менеджер/);
  assert.match(await page.locator("#neerc-import-receipt").textContent(), /Добавлено: 1/);
  await open.click();
  assert.equal(await paste.inputValue(), "");
  await paste.fill("Черновик");
  await page.keyboard.press("Escape");
  await page.locator('#modal textarea[name="tsv"]').waitFor({state:"detached"});
});

test("dispatcher assigns a named volunteer in one step and safely retries an uncertain response", async t => {
  const page = await workspace(t);
  await page.evaluate(() => {
    fixture.writes = [];
    fixture.intercept = (url, options) => {
      if (url.pathname === "/api/volunteers") return Response.json({volunteers: [
        {id:20, managerId:1, name:"Лена", available:true, free:true},
        {id:21, managerId:42, name:"Чужой пул", available:true, free:true},
      ]});
      if (url.pathname !== "/api/tasks/7/assign") return;
      fixture.writes.push({body:JSON.parse(options.body), key:options.headers["Idempotency-Key"]});
      if (fixture.writes.length === 1) return new Promise((_, reject) => {
        fixture.releaseAssign = () => reject(new TypeError("Потерян ответ"));
      });
      fixture.task.assignments = [{volunteerId:20}];
      return Response.json(fixture.task);
    };
  });
  await page.locator('[data-open-task="7"]').first().click();
  await page.locator('#task-detail [data-action="assign"]').click();
  const chooser = page.locator("#assignment-form");
  const direct = chooser.getByRole("button", {name:"Назначить: Лена", exact:true});
  await direct.waitFor();
  assert.ok(await chooser.getByText("Чужой пул").isHidden());
  await direct.click();
  await page.waitForFunction(() => fixture.releaseAssign);
  assert.ok(await direct.isDisabled());
  await page.evaluate(() => fixture.releaseAssign());
  await chooser.getByRole("alert").getByText("Потерян ответ").waitFor();
  await direct.click();
  await page.locator("#task-detail").waitFor();
  const writes = await page.evaluate(() => fixture.writes);
  assert.ok(writes[0].key);
  assert.deepEqual(writes, Array(2).fill({body:{mode:"manual", volunteerIds:[20]}, key:writes[0].key}));
  assert.equal(await page.locator('#task-detail [data-action="assign"]').count(), 0);
});

test("appearance follows the selected user and system theme; hall navigation survives polling", async t => {
  const page = await workspace(t);
  const theme = page.getByLabel("Тема оформления", {exact:true});
  assert.equal(await theme.count(), 1);
  assert.ok(await theme.isHidden());
  await page.locator(".appearance-settings > summary").click();
  await theme.selectOption("dark");
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  await page.reload();
  await page.locator(".board-card").first().waitFor();
  assert.equal(await theme.inputValue(), "dark");
  await page.locator(".appearance-settings > summary").click();
  await theme.selectOption("system");
  await page.emulateMedia({colorScheme:"dark"});
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  await page.emulateMedia({colorScheme:"light"});
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  await theme.selectOption("dark");
  await page.evaluate(async () => {
    fixture.boot.tags = [{id:1,name:"Актовый зал",kind:"hall"}];
    fixture.boot.revision = "tags-r2";
    await tick();
  });
  const halls = page.locator('details[data-nav-group="halls"]');
  assert.equal(await halls.getAttribute("open"), null);
  await halls.locator("summary").click();
  await page.evaluate(async () => {
    fixture.boot.tags[0].name = "Актовый зал 2";
    fixture.boot.revision = "tags-r3";
    await tick();
  });
  assert.equal(await halls.getByRole("button", {name:"Актовый зал 2"}).isVisible(), true);
  await page.evaluate(async () => {
    fixture.boot.csrf = "second-account";
    fixture.boot.user = {id: 20, name: "Автор", roles: ["organizer"]};
    fixture.boot.users = [fixture.boot.user];
    fixture.boot.revision = "other-user";
    await tick();
  });
  assert.equal(await theme.inputValue(), "system");
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
});

test("standard task opens ready to type and advanced settings reach the same publication endpoint", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.writes = [];
    fixture.boot.tags = [{id:5, kind:"direction", name:"Техника"}, {id:8, kind:"hall", name:"Зал A"}];
    fixture.boot.revision = "creation";
    fixture.intercept = (url, options) => {
      if (url.pathname !== "/api/tasks" || options.method !== "POST") return;
      const body = JSON.parse(options.body);
      fixture.writes.push(body);
      fixture.task = {...fixture.task, ...body, title:"Отдельный заголовок"};
      return Response.json({tasks:[fixture.task]});
    };
    await tick();
  });
  const create = page.getByRole("button", {name:"Создать задачу", exact:true});
  await create.click();
  const form = page.locator("#create-task-form");
  assert.ok(await form.locator("textarea").evaluate(node => document.activeElement === node));
  assert.equal(await form.locator(':is(input,textarea,select):visible').count(), 1);
  await page.keyboard.type("Сверить список");
  await form.getByRole("button", {name:"Опубликовать"}).click();
  await page.getByRole("heading", {name:"Отдельный заголовок", exact:true}).waitFor();
  assert.equal(await page.locator(".detail-description").textContent(), "Сверить список");
  await page.keyboard.press("Escape");
  await create.click();
  await form.locator("textarea").fill("Принести стойку");
  await form.getByText("Параметры задачи", {exact:true}).click();
  await form.getByLabel("Зал A").check();
  await form.getByLabel("Техника").check();
  await form.locator('[name="priority"]').selectOption("high");
  await form.locator('[name="volunteerTarget"]').fill("2");
  await form.getByRole("button", {name:"Опубликовать"}).click();
  await page.locator("#task-detail").waitFor();
  const drafts = await page.evaluate(() => fixture.writes);
  assert.deepEqual(drafts, [
    {description:"Сверить список", teamIds:[], tagIds:[], hallIds:[], allHalls:false, priority:"normal", volunteerTarget:"", needsStrongVolunteers:false},
    {description:"Принести стойку", teamIds:[], tagIds:[5], hallIds:[8], allHalls:false, priority:"high", volunteerTarget:"2", needsStrongVolunteers:false},
  ]);
});

test("list assignment previews an exact group, ignores stale previews and returns to the list", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.writes = [];
    const pool = [{id:20, managerId:1, name:"Лена", available:true, free:true},
      {id:22, managerId:1, name:"Игорь", available:true, free:true}];
    fixture.intercept = (url, options) => {
      if (url.pathname === "/api/volunteers") return Response.json({volunteers:pool});
      if (url.pathname === "/api/volunteers/preview") {
        const {mode, volunteerIds} = JSON.parse(options.body);
        const recipients = mode === "free" ? pool : pool.filter(person => volunteerIds.includes(person.id));
        if (mode === "manual") return new Promise(resolve => {
          fixture.releasePreview = () => resolve(Response.json({volunteers:recipients}));
        });
        return Response.json({volunteers:recipients});
      }
      if (url.pathname === "/api/tasks/7/assign") {
        fixture.writes.push(JSON.parse(options.body));
        fixture.task.assignments = [{volunteerId:20}, {volunteerId:22}];
        return Response.json(fixture.task);
      }
    };
  });
  await page.locator('.task-row-assign[data-id="7"]').click();
  const chooser = page.locator("#assignment-form");
  await chooser.getByText("Выбрать нескольких").click();
  await chooser.getByRole("checkbox", {name:/Лена/}).check();
  await page.waitForFunction(() => fixture.releasePreview);
  const submit = chooser.getByRole("button", {name:"Назначить выбранных"});
  assert.ok(await submit.isDisabled());
  await chooser.getByLabel("Добавить к выбору").selectOption("free");
  await chooser.locator("#assignment-preview li").nth(1).waitFor();
  await page.evaluate(() => fixture.releasePreview());
  assert.deepEqual(await chooser.locator("#assignment-preview li").allTextContents(), ["Лена","Игорь"]);
  assert.deepEqual(await page.evaluate(() => fixture.writes), []);
  await submit.click();
  await page.locator("#modal").waitFor({state:"hidden"});
  await page.locator('.task-row-assign[data-id="7"]').waitFor({state:"hidden"});
  assert.deepEqual(await page.evaluate(() => fixture.writes), [{mode:"manual", volunteerIds:[20,22]}]);
});

test("cancel and permission changes dismiss the right assignment chooser without sending", async t => {
  const page = await workspace(t);
  await page.evaluate(() => {
    fixture.intercept = url => url.pathname === "/api/volunteers" && new Promise(resolve => {
      fixture.releasePool = () => resolve(Response.json({volunteers:[{id:20, managerId:1, name:"Лена"}]}));
    });
  });
  const row = page.locator('.task-row-assign[data-id="7"]');
  await row.click();
  await page.waitForFunction(() => fixture.releasePool);
  await page.keyboard.press("Escape");
  await page.evaluate(() => fixture.releasePool());
  assert.ok(await page.locator("#modal").isHidden());
  await page.evaluate(() => { fixture.intercept = null; });
  await page.locator('[data-open-task="7"]').first().click();
  const assign = page.locator('#task-detail [data-action="assign"]');
  await assign.click();
  await page.locator(".assignment-direct").waitFor();
  await page.keyboard.press("Escape");
  await assign.waitFor();
  assert.ok(await assign.evaluate(button => button === document.activeElement));
  await assign.click();
  await page.locator(".assignment-direct").waitFor();
  await page.evaluate(async () => {
    fixture.task.canAssign = false;
    fixture.task.canClaim = false;
    fixture.task.canWork = false;
    fixture.boot.revision = "readonly";
    await tick();
  });
  assert.ok(await page.locator("#task-detail").isVisible());
  assert.equal(await assign.count(), 0);
  assert.equal(await row.count(), 0);
  assert.ok(await page.getByText("Этот холл доступен для просмотра.").isVisible());
  assert.ok(!(await page.evaluate(() => fixture.calls)).includes("/api/tasks/7/assign"));
});

test("task progress follows real stages and acceptance counts across completion, cancellation and reset", async t => {
  const page = await workspace(t);
  await page.locator('[data-open-task="7"]').first().click();
  const detail = page.locator("#task-detail");
  const stage = detail.getByRole("progressbar", {name:/Этап/});
  const accepted = detail.getByRole("progressbar", {name:/Взяли в работу/});
  async function change(values) {
    await page.evaluate(async values => {
      Object.assign(fixture.task, values);
      fixture.boot.revision += "x";
      await tick();
    }, values);
  }
  async function value(bar) { return bar.evaluate(el => [el.value, el.max]); }
  await detail.waitFor();
  assert.equal(await stage.count(), 1);
  assert.deepEqual(await value(stage), [1,4]);
  const assigned = [{volunteerId:20, acceptedAt:null}, {volunteerId:22, acceptedAt:null}];
  await change({assignments:assigned, assignedBy:1, awaitingAcceptance:true});
  assert.deepEqual(await value(stage), [2,4]);
  assert.deepEqual(await value(accepted), [0,2]);
  assigned[1].acceptedAt = "2026-12-03T08:00:00Z";
  await change({status:"in_progress", assignments:assigned, awaitingAcceptance:false});
  assert.deepEqual(await value(stage), [3,4]);
  assert.deepEqual(await value(accepted), [1,2]);
  await change({status:"done"});
  assert.deepEqual(await value(stage), [4,4]);
  assert.deepEqual(await value(accepted), [1,2]);
  await change({status:"cancelled"});
  assert.equal(await stage.count(), 0);
  assert.deepEqual(await value(accepted), [1,2]);
  await change({status:"queued", assignedBy:null, assignments:[], generation:2});
  assert.deepEqual(await value(stage), [1,4]);
  assert.equal(await accepted.count(), 0);
  await change({status:"in_progress", claimedBy:7, assignments:[{volunteerId:20}, {volunteerId:22}]});
  assert.deepEqual(await value(stage), [3,4]);
  assert.equal(await accepted.count(), 0);
});

test("assignment candidates distinguish stated availability from the actual task count", async t => {
  const page = await workspace(t);
  await page.evaluate(() => {
    fixture.intercept = url => url.pathname === "/api/volunteers" && Response.json({volunteers:[
      {id:20, name:"Лена", managerId:1, available:false, free:false, tasks:[]},
      {id:22, name:"Игорь", managerId:1, available:true, free:false, tasks:[{id:2},{id:4}]},
    ]});
  });
  await page.locator('.task-row-assign[data-id="7"]').click();
  const lena = page.locator(".assignment-person").filter({hasText:"Лена"});
  const igor = page.locator(".assignment-person").filter({hasText:"Игорь"});
  await lena.waitFor();
  assert.match(await lena.innerText(), /Недоступен/);
  assert.match(await lena.innerText(), /Без задач/);
  assert.match(await igor.innerText(), /Доступен/);
  assert.match(await igor.innerText(), /Задач: 2/);
});

test("pool capacity, hall readiness and delivery progress use their own denominators", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.hallChecksEnabled = true; fixture.boot.revision = "bars-a";
    fixture.checks = [{id:15,title:"Полдень",state:"ENABLED",halls:[
      {name:"A",status:"ready"},{name:"B",status:"pending"},{name:"C",status:"fail"},
    ]}];
    fixture.intercept = url => {
      if (url.pathname === "/api/volunteers") return Response.json({volunteers:[
        {id:11,name:"Лена",managerId:1,available:true,tasks:[]},
        {id:12,name:"Оля",managerId:1,available:true,tasks:[{id:7,title:"Кабель"}]},
        {id:13,name:"Олег",managerId:1,available:false,tasks:[{id:7,title:"Кабель"}]},
        {id:14,name:"Иван",managerId:1,available:false,tasks:[]},
      ]});
      if (url.pathname === "/api/deliveries") return Response.json({deliveries:[],progress:{handled:9,total:10}});
    };
    await tick();
  });
  async function checkBar(label, expected) {
    const bar = page.getByRole("progressbar",{name:label,exact:true});
    await bar.waitFor();
    assert.deepEqual(await bar.evaluate(el => [el.value,el.max]), expected);
  }
  await page.locator('[data-nav="volunteers"]').click();
  await checkBar("Свободны для новой задачи", [1,4]);
  const busy = page.locator(".volunteer-card").filter({hasText:"Олег"});
  assert.ok(await busy.locator('[data-workload=busy]').isVisible());
  assert.ok(await busy.locator('[data-availability=unavailable]').isVisible());
  await page.locator('[data-nav="checks"]').click();
  await checkBar("Готовность залов: Полдень", [1,3]);
  await page.locator("#hall-check-filter").selectOption("pending");
  await checkBar("Готовность залов: Полдень", [1,3]);
  await page.locator('[data-nav="deliveries"]').click();
  await checkBar("Обработано отправок", [9,10]);
});

test("late publication keeps a subsequently opened task and closed assignment access is removed", async t => {
  const page = await workspace(t);
  await page.evaluate(() => {
    fixture.intercept = (url, options) => {
      if (url.pathname === "/api/tasks" && options.method === "POST") return new Promise(resolve => {
        fixture.finishPost = () => resolve(Response.json({tasks:[{id:15}]}));
      });
      if (url.pathname === "/api/tasks/15") return Response.json({...fixture.task,id:15});
    };
  });
  await page.getByRole("button", {name:"Создать задачу", exact:true}).click();
  await page.locator("#create-task-form textarea").fill("Обычная задача");
  await page.getByRole("button", {name:"Опубликовать", exact:true}).click();
  await page.waitForFunction(() => fixture.finishPost);
  await page.keyboard.press("Escape");
  await page.locator('[data-open-task="7"]').first().click();
  await page.locator('#task-detail[data-task-id="7"]').waitFor();
  await page.evaluate(() => fixture.finishPost());
  await page.getByText("Задача опубликована", {exact:true}).waitFor();
  assert.ok(await page.locator('#task-detail[data-task-id="7"]').isVisible());
  await page.locator('#task-detail [data-action="assign"]').click();
  await page.locator(".assignment-direct").waitFor();
  await page.evaluate(async () => {
    fixture.intercept = url => url.pathname === "/api/tasks/7" && Response.json({error:"Доступ отозван"}, {status:403});
    fixture.boot.revision = "access-revoked";
    await tick();
  });
  assert.ok(await page.locator("#modal").isHidden());
});

test("choosing one person for a task requesting a team reviews the shortfall before sending", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.task.volunteerTarget = "2–3";
    fixture.boot.revision = "needs-team";
    fixture.writes = [];
    fixture.intercept = (url, options) => {
      if (url.pathname === "/api/volunteers/preview") return Response.json({volunteers:[{id:20,name:"Дежурный"}]});
      if (url.pathname === "/api/tasks/7/assign") {
        fixture.writes.push(JSON.parse(options.body));
        return Response.json({...fixture.task, assignments:[{volunteerId:20}]});
      }
    };
    await tick();
  });
  await page.locator('.task-row-assign[data-id="7"]').click();
  const chooser = page.locator("#assignment-form");
  const mode = chooser.locator(".assignment-bulk");
  await mode.waitFor();
  assert.ok(await mode.evaluate(section => section.open));
  await mode.locator("summary").click();
  await chooser.getByRole("button", {name:"Назначить: Дежурный", exact:true}).click();
  assert.deepEqual(await page.evaluate(() => fixture.writes), []);
  await chooser.getByText("Выбрано: 1 / нужно 2–3", {exact:true}).waitFor();
  await chooser.getByRole("button", {name:"Назначить выбранных"}).click();
  await page.locator("#modal").waitFor({state:"hidden"});
  assert.deepEqual(await page.evaluate(() => fixture.writes), [{mode:"manual", volunteerIds:[20]}]);
});

test("people group by capacity or task independently of layout and show each real assigned stage", async t => {
  const page = await workspace(t);
  await page.evaluate(() => {
    const task = {id:71,title:"Разнести воду",status:"in_progress",canReassign:true};
    const other = {id:72,title:"Разнести воду",status:"queued",canReassign:false};
    fixture.people = [
      {id:11,name:"Лена",managerId:1,available:true,tasks:[task,other]},
      {id:12,name:"Ян",managerId:1,available:true,tasks:[task]},
      {id:13,name:"Ира",managerId:1,available:false,tasks:[]},
      {id:14,name:"Лина",managerId:1,available:true,tasks:[]},
      {id:15,name:"Нина",managerId:1,tasks:[]},
    ];
    fixture.intercept = url => {
      if (url.pathname === "/api/volunteers") return Response.json({volunteers:fixture.people});
      if (url.pathname === "/api/tasks/71") return Response.json(task);
    };
  });
  await page.locator('[data-nav="volunteers"]').click();
  const pool = page.locator("#volunteers-results");
  const layout = pool.getByRole("group",{name:"Вид волонтёров"});
  const groups = pool.getByRole("group",{name:"Группировка волонтёров"});
  const capacity = group => pool.locator('[data-capacity-group="'+group+'"]');
  await capacity("busy").waitFor();
  assert.equal(await layout.getByRole("button",{name:"Список"}).getAttribute("aria-pressed"),"true");
  assert.equal(await groups.getByRole("button",{name:"По занятости"}).getAttribute("aria-pressed"),"true");
  assert.equal(await pool.locator("[data-person-id]").count(),5);
  assert.deepEqual(await Promise.all(["free","busy","unavailable","unknown"].map(key => capacity(key).locator("[data-person-id]").count())),[1,2,1,1]);
  const person = capacity("busy").locator('[data-person-id="11"]');
  assert.deepEqual(await person.locator(".pool-task [data-open-task]").evaluateAll(buttons => buttons.map(b => b.dataset.openTask)),["71","72"]);
  assert.deepEqual(await person.locator(".pool-task-status .status").allTextContents(),["В процессе","Ждёт принятия"]);
  assert.deepEqual(await person.getByRole("progressbar").evaluateAll(bars => bars.map(b => [b.value,b.max,b.getAttribute("aria-valuetext")])),
    [[3,4,"3 из 4"],[2,4,"2 из 4"]]);
  assert.ok(await person.locator('[data-task-id="71"][data-action="transfer-volunteer"]').isVisible());
  assert.equal(await person.locator('[data-task-id="72"][data-action="transfer-volunteer"]').count(),0);
  assert.equal(await capacity("free").getByRole("progressbar").count(),0);
  const shape = page.getByRole("combobox",{name:"Форма индикаторов прогресса"});
  const mini = person.locator(".pool-task-status .progress-indicator").first();
  const ring = await mini.boundingBox();
  assert.ok(ring.width > 0 && ring.width === ring.height);
  await page.locator(".appearance-settings > summary").click();
  await shape.selectOption("bar");
  const bar = await mini.boundingBox();
  assert.ok(bar.width > bar.height && bar.height > 0);
  await shape.selectOption("ring");
  await person.locator('[data-open-task="71"]').click();
  await page.locator('#task-detail[data-task-id="71"]').waitFor();
  await page.keyboard.press("Escape");
  await layout.getByRole("button",{name:"Доска"}).click();
  await pool.getByRole("region",{name:"Доска волонтёров"}).waitFor();
  assert.equal(await pool.locator("[data-capacity-group]").count(),4);
  assert.equal(await pool.getAttribute("data-pool-group"),"capacity");
  await groups.getByRole("button",{name:"По задачам"}).click();
  const crew = id => page.locator('[data-team-id="'+id+'"]');
  assert.equal(await page.getByRole("button",{name:"По задачам",exact:true}).getAttribute("aria-pressed"),"true");
  await crew(71).waitFor();
  assert.deepEqual(await crew(71).locator("[data-person-id]").evaluateAll(els=>els.map(el=>el.dataset.personId)),["11","12"]);
  assert.equal(await crew(72).locator("[data-person-id]").count(),1);
  assert.equal(await crew(71).locator('[data-action="transfer-volunteer"]').count(),2);
  assert.equal(await crew(72).locator('[data-action="transfer-volunteer"]').count(),0);
  assert.equal(await crew(71).getByRole("progressbar").count(),1);
  assert.equal(await crew(71).locator(".pool-team-heading progress").getAttribute("value"),"3");
  assert.equal(await crew(72).locator(".pool-team-heading progress").getAttribute("value"),"2");
  assert.equal(await crew(71).locator(".pool-team-members progress").count(),0);
  assert.deepEqual(await page.getByRole("progressbar",{name:"Свободны для новой задачи",exact:true}).evaluate(el=>[el.value,el.max]),[1,5]);
  assert.equal(await crew("unassigned").locator('[data-capacity="free"][data-person-id]').count(),1);
  assert.equal(await crew("unassigned").locator('[data-capacity="unavailable"][data-person-id]').count(),1);
  await groups.getByRole("button",{name:"По занятости"}).click();
  assert.equal(await page.locator(".volunteer-card").count(),5);
  assert.equal(await page.locator('.volunteer-card[data-capacity="busy"]').count(),2);
  await page.locator('[data-nav="tasks"][data-scope=all]').click();
  await page.locator('[data-nav="volunteers"]').click();
  assert.equal(await groups.getByRole("button",{name:"По занятости"}).getAttribute("aria-pressed"),"true");
  assert.equal(await layout.getByRole("button",{name:"Доска"}).getAttribute("aria-pressed"),"true");
  await page.getByRole("button",{name:"По задачам",exact:true}).click();
  await page.evaluate(async () => {
    fixture.people[0].tasks.shift();
    fixture.people[0].tasks[0].status = "in_progress";
    fixture.boot.revision="crew-moved";await tick();
  });
  assert.equal(await crew(71).locator("[data-person-id]").count(),1);
  assert.equal(await crew(72).locator("[data-person-id]").count(),1);
  assert.equal(await crew(72).locator(".pool-team-heading progress").getAttribute("value"),"3");
  await page.evaluate(async () => {fixture.people[1].tasks[0].status = "done";fixture.boot.revision="finished-crew";await tick();});
  assert.equal(await crew(71).count(),0);
  assert.ok(await crew("unassigned").locator('[data-person-id="12"]').isVisible());
});

test("pool preferences migrate the former people view and keep layout and grouping per account", async t => {
  const page = await workspace(t);
  const nav = page.locator('[data-nav="volunteers"]');
  const pool = page.locator("#volunteers-results");
  await page.evaluate(() => localStorage.setItem("nerc:1:poolView","people"));
  await nav.click();
  await pool.locator(".pool-groups").waitFor();
  assert.equal(await pool.getAttribute("data-pool-group"),"capacity");
  assert.equal(await page.evaluate(() => localStorage.getItem("nerc:1:poolView")),"capacity");
  await pool.getByRole("button",{name:"Доска",exact:true}).click();
  await pool.getByRole("button",{name:"По задачам",exact:true}).click();
  await page.reload();
  await nav.click();
  await pool.locator(".pool-groups").waitFor();
  assert.equal(await pool.getAttribute("data-pool-group"),"tasks");
  assert.equal(await pool.getAttribute("data-pool-layout"),"board");
  await page.evaluate(async () => {
    fixture.boot.csrf = "second-pool-account";
    fixture.boot.user = {id:2,name:"Другой менеджер",roles:["manager"]};
    fixture.boot.users = [fixture.boot.user];
    fixture.boot.revision = "other-pool";
    await tick();
  });
  await nav.click();
  await pool.locator(".pool-groups").waitFor();
  assert.equal(await pool.getAttribute("data-pool-group"),"capacity");
  assert.equal(await pool.getAttribute("data-pool-layout"),"list");
});

async function dashboardFixture(t) {
  const page = await workspace(t);
  await page.evaluate(async () => {
    const f = fixture;
    f.teams = [
      {id:41,name:"TC",prefix:"TC",version:1,canManage:false,taskIds:[7],volunteerIds:[]},
      {id:42,name:"LIVE",prefix:"LI",version:1,canManage:true,taskIds:[8],volunteerIds:[21]},
    ];
    f.tasks = [f.task, {...f.task,id:8,description:"Передать эфир"}, {...f.task,id:9,description:"Проверить сцену"}];
    f.people = [{id:20,name:"Елена",available:true,managerId:1,activeTaskCount:0,tasks:[]},
      {id:21,name:"Сергей",available:true,managerId:1,activeTaskCount:1,tasks:[]}];
    let revision = 0;
    f.publishTeams = () => {
      f.boot.teams = f.teams.map(({id,name,prefix,version,canManage}) => ({id,name,prefix,version,canManage}));
      f.boot.revision = "teams-" + ++revision;
    };
    f.writes = [];
    f.intercept = async (url,options) => {
      const team = f.teams.find(item => item.id === Number(url.searchParams.get("teamId")));
      const body = options.body && JSON.parse(options.body);
      if (url.pathname === "/api/tasks") {
        if (body) {
          f.writes.push({path:url.pathname,body});
          return Response.json({tasks:[]});
        }
        if (team?.id === 41 && f.waitTC) {
          f.waitTC = false;
          await new Promise(resolve => { f.releaseTC = resolve; });
        }
        return Response.json({tasks:team ? f.tasks.filter(task => team.taskIds.includes(task.id)) : f.tasks});
      }
      if (url.pathname === "/api/volunteers") return Response.json({volunteers:team ? f.people.filter(person => team.volunteerIds.includes(person.id)) : f.people});
      const match = url.pathname.match(/^\/api\/teams(?:\/(\d+)(\/delete)?)?$/);
      if (!match) return;
      const item = f.teams.find(team => team.id === Number(match[1]));
      if (!body) return Response.json(item);
      f.writes.push({path:url.pathname,body});
      if (item && body.version !== item.version) return Response.json({error:"Конфликт версии"},{status:409});
      if (match[2]) {
        f.teams = f.teams.filter(team => team !== item);
        f.publishTeams();
        return Response.json({ok:true});
      }
      if (f.teams.some(team => team !== item && team.name === body.name)) return Response.json({error:"Команда с таким названием уже существует"},{status:409});
      const saved = item || {id:43,canManage:true,taskIds:[],volunteerIds:[]};
      Object.assign(saved,body,{version:(item?.version || 0) + 1});
      if (!item) f.teams.push(saved);
      f.publishTeams();
      return Response.json(saved);
    };
    f.publishTeams();
    await tick();
  });
  return page;
}

test("team dashboards isolate late task results, pool workload, filter paths and shared renames", async t => {
  const page = await dashboardFixture(t);
  const tc = page.getByRole("button",{name:"TC",exact:true});
  const live = page.getByRole("button",{name:"LIVE",exact:true});
  assert.equal(await tc.locator("..").getAttribute("open"),"");
  await page.evaluate(() => { fixture.waitTC = true; });
  await tc.click();
  await page.waitForFunction(() => !!fixture.releaseTC);
  await live.click();
  const task = page.locator(".board-card");
  await task.first().waitFor();
  await page.evaluate(() => fixture.releaseTC());
  assert.deepEqual(await task.evaluateAll(nodes => nodes.map(node => node.dataset.openTask)),["8"]);
  await page.getByRole("button",{name:"Волонтёры",exact:true}).click();
  await page.locator('[data-capacity-group="busy"] [data-person-id="21"]').waitFor();
  assert.ok(await page.getByText("Есть задачи вне этой команды").isVisible());
  assert.equal(await page.locator(".volunteer-tasks").count(),0);
  await page.getByRole("button",{name:"Задачи",exact:true}).click();
  await task.first().waitFor();
  await page.getByRole("searchbox",{name:"Поиск по названию, описанию или номеру"}).fill("эфир");
  await page.waitForFunction(() => fixture.calls.some(path => path.includes("teamId=42") && path.includes("q=")));
  await page.evaluate(async () => { const team=fixture.teams[1]; team.name="Прямой эфир"; team.version++; fixture.publishTeams(); await tick(); });
  assert.ok(await page.getByRole("heading",{name:"Прямой эфир"}).isVisible());
  assert.equal(await page.getByRole("button",{name:"Прямой эфир",exact:true}).locator(".team-mark").innerText(),"LI");
  assert.equal(await page.locator("#task-filters [name=q]").inputValue(),"эфир");
  await page.getByRole("button",{name:"Все задачи",exact:true}).click();
  await page.locator('[data-open-task="7"]').waitFor();
  assert.equal(await task.count(),3);
  assert.equal(await page.locator("#task-filters [name=q]").inputValue(),"");
  await tc.click();
  await task.first().waitFor();
  assert.equal(await page.getByRole("button",{name:"Настроить команду"}).count(),0);
  await page.evaluate(async () => {
    fixture.boot.user.roles=["organizer"]; fixture.teams.forEach(team => team.canManage=false); fixture.publishTeams(); await tick();
  });
  assert.equal(await page.getByRole("button",{name:"Волонтёры",exact:true}).count(),0);
  assert.equal(await page.getByRole("button",{name:"Создать команду"}).count(),0);
  await page.locator(".board-create-desktop").click();
  await page.locator("#create-task-form [name=description]").fill("Сверить список");
  await page.getByRole("button",{name:"Опубликовать"}).click();
  await page.waitForFunction(() => fixture.writes.some(x => x.path === "/api/tasks"));
  assert.deepEqual(await page.evaluate(() => fixture.writes.at(-1).body.teamIds),[41]);
  await page.evaluate(async () => { fixture.teams.shift(); fixture.publishTeams(); await tick(); });
  await page.getByRole("heading",{name:"Все задачи"}).waitFor();
  assert.equal(await tc.count(),0);
});

test("curated team editor creates, merges concurrent roster changes, handles duplicate names and deletes only after confirmation", async t => {
  const page = await dashboardFixture(t);
  await page.evaluate(() => {
    fixture.tasks[1].identifier = "СЦ-8";
    fixture.tasks[2].description += " после СЦ-8";
  });
  const form = page.locator("#work-team-form");
  await page.getByRole("button",{name:"Создать команду"}).click();
  await form.getByLabel("Название команды").fill("Сцена");
  const tasks = form.locator('[data-resource="taskIds"]');
  await tasks.locator("summary").click();
  for (const query of ["сц-8","#008"]) {
    await tasks.getByRole("searchbox").fill(query);
    await tasks.getByRole("checkbox",{name:/Передать эфир/}).waitFor();
    assert.equal(await tasks.getByRole("checkbox").count(),1);
  }
  await tasks.getByRole("searchbox").fill("эфир");
  await tasks.getByRole("checkbox",{name:/Передать эфир/}).check();
  assert.equal(await tasks.getByRole("checkbox").count(),1);
  const people = form.locator('[data-resource="volunteerIds"]');
  await people.locator("summary").click();
  await people.getByRole("checkbox",{name:"Елена"}).check();
  await form.getByRole("button",{name:"Создать команду"}).click();
  await page.getByRole("heading",{name:"Сцена",exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.writes[0]),{path:"/api/teams",body:{name:"Сцена",taskIds:[8],volunteerIds:[20]}});
  await page.getByRole("button",{name:"Настроить команду"}).click();
  await form.getByLabel("Название команды").fill("Большая сцена");
  await people.locator("summary").click();
  await people.getByRole("checkbox",{name:"Сергей"}).waitFor();
  await tasks.locator("summary").click();
  await tasks.getByRole("checkbox",{name:/Передать эфир/}).uncheck();
  await tasks.getByRole("checkbox",{name:/Проверить сцену/}).check();
  await page.evaluate(async () => {
    const team=fixture.teams.at(-1); team.taskIds.push(7); team.volunteerIds=[20,22];
    fixture.people[1]={...fixture.people[1],id:22,name:"Лиза"}; team.version++; fixture.publishTeams(); await tick();
  });
  assert.ok(await form.getByRole("button",{name:"Сохранить"}).isDisabled());
  assert.equal(await form.getByLabel("Название команды").inputValue(),"Большая сцена");
  await form.getByRole("button",{name:"Обновить данные"}).click();
  await page.waitForFunction(() => !document.querySelector("#work-team-form [type=submit]").disabled);
  assert.equal(await people.getByRole("checkbox",{name:"Сергей"}).count(),0);
  assert.ok(await people.getByRole("checkbox",{name:"Лиза"}).isChecked());
  assert.ok(await tasks.getByRole("checkbox",{name:/Дежурство/}).isChecked());
  assert.ok(await tasks.getByRole("checkbox",{name:/Проверить сцену/}).isChecked());
  assert.ok(!await tasks.getByRole("checkbox",{name:/Передать эфир/}).isChecked());
  await form.getByLabel("Название команды").fill("TC");
  await form.getByRole("button",{name:"Сохранить"}).click();
  await form.getByText("Команда с таким названием уже существует").waitFor();
  await form.getByLabel("Название команды").fill("Большая сцена");
  await form.getByRole("button",{name:"Сохранить"}).click();
  await page.getByRole("heading",{name:"Большая сцена",exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.writes.at(-1)),{path:"/api/teams/43",body:{name:"Большая сцена",version:2,taskIds:[7,9]}});
  assert.deepEqual(await page.evaluate(() => fixture.teams.at(-1).volunteerIds),[20,22]);
  await page.getByRole("button",{name:"Настроить команду"}).click();
  await form.getByRole("button",{name:"Удалить команду"}).click();
  const confirm = page.locator("#delete-work-team-form");
  await confirm.getByRole("button",{name:"Отмена"}).click();
  assert.equal(await page.evaluate(() => fixture.writes.filter(x => x.path.endsWith("/delete")).length),0);
  await page.getByRole("button",{name:"Настроить команду"}).click();
  await form.getByRole("button",{name:"Удалить команду"}).click();
  await confirm.getByRole("button",{name:"Удалить команду"}).click();
  await page.getByRole("heading",{name:"Все задачи"}).waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.writes.at(-1)),{path:"/api/teams/43/delete",body:{version:3}});
  assert.equal(await page.locator(".board-card").count(),3);
});

test("team edit handles an unobserved version conflict, an uncertain response and loss of management rights", async t => {
  const page = await dashboardFixture(t);
  await page.getByRole("button",{name:"LIVE",exact:true}).click();
  await page.getByRole("button",{name:"Настроить команду"}).click();
  const form = page.locator("#work-team-form");
  await form.getByLabel("Название команды").fill("Операторы");
  await page.evaluate(() => { fixture.teams[1].version++; fixture.teams[1].volunteerIds.push(20); });
  await form.getByRole("button",{name:"Сохранить"}).click();
  await form.getByRole("button",{name:"Обновить данные"}).waitFor();
  assert.ok(await form.getByRole("button",{name:"Сохранить"}).isDisabled());
  await form.getByRole("button",{name:"Обновить данные"}).click();
  const resources = form.locator('[data-resource="volunteerIds"]');
  await resources.locator("summary").click();
  assert.ok(await resources.getByRole("checkbox",{name:"Елена"}).isChecked());
  assert.equal(await form.getByLabel("Название команды").inputValue(),"Операторы");
  await page.evaluate(() => {
    const handle = fixture.intercept;
    let receipt;
    fixture.ambiguous = [];
    fixture.intercept = async (url,opt) => {
      if (url.pathname !== "/api/teams/42" || !opt.body) return handle(url,opt);
      fixture.ambiguous.push([opt.body,opt.headers["Idempotency-Key"]]);
      if (receipt) return Response.json(receipt);
      receipt = await (await handle(url,opt)).json();
      throw new TypeError("disconnected");
    };
  });
  await form.getByRole("button",{name:"Сохранить"}).click();
  await form.getByText("Сервер не подтвердил результат.",{exact:false}).waitFor();
  assert.ok(await form.getByLabel("Название команды").isDisabled());
  await page.evaluate(() => tick());
  await form.getByRole("button",{name:"Сохранить"}).click();
  await page.getByRole("heading",{name:"Операторы"}).waitFor();
  await page.waitForFunction(() => fixture.ambiguous.length === 2);
  assert.deepEqual(await page.evaluate(() => fixture.ambiguous[0]),await page.evaluate(() => fixture.ambiguous[1]));
  await page.getByRole("button",{name:"Волонтёры",exact:true}).click();
  await page.locator('[data-person-id="20"]').waitFor();
  await page.getByRole("button",{name:"Настроить команду"}).click();
  await form.getByLabel("Название команды").fill("Локальный черновик");
  await page.evaluate(async () => { fixture.boot.user.roles=["organizer"]; fixture.teams[1].canManage=false; fixture.publishTeams(); await tick(); });
  await page.locator(".board-card").first().waitFor();
  assert.ok(await page.getByRole("heading",{name:"Операторы"}).isVisible());
  assert.equal(await page.locator("#modal[open]").count(),0);
  assert.equal(await page.locator("[data-team-tab=volunteers]").count(),0);
  assert.equal(await page.locator("[data-action=edit-work-team]:visible").count(),0);
});

test("author routes a task to zero or many live teams independently of halls, including overriding a dashboard", async t => {
  const page = await dashboardFixture(t);
  await page.evaluate(async () => {
    fixture.boot.user.roles = ["organizer"];
    fixture.teams.forEach(team => team.canManage=false);
    fixture.teams.push({id:45,name:"Церемонии",version:1,canManage:false,taskIds:[],volunteerIds:[]});
    fixture.boot.tags=[{id:15,kind:"hall",name:"Зал A"}];
    fixture.publishTeams();
    await tick();
  });
  const create = page.locator(".board-create-desktop");
  const form = page.locator("#create-task-form");
  const teams = form.getByRole("group",{name:"Команды",exact:true});
  const send = async name => {
    await form.getByRole("textbox",{name:"Описание"}).fill(name);
    await form.getByRole("button",{name:"Опубликовать"}).click();
    await page.waitForFunction(() => !document.querySelector("#modal").open);
  };
  await create.click();
  assert.equal(await teams.locator("input:checked").count(),0);
  assert.ok(await teams.getByText("Без команды — на разбор всем менеджерам.").isVisible());
  await send("Без команды");
  await page.getByRole("button",{name:"TC",exact:true}).click();
  await create.click();
  assert.ok(await teams.getByRole("checkbox",{name:"TC",exact:true}).isChecked());
  await teams.getByRole("checkbox",{name:"TC",exact:true}).uncheck();
  await teams.getByRole("checkbox",{name:"LIVE",exact:true}).check();
  await teams.getByRole("checkbox",{name:"Церемонии",exact:true}).check();
  await form.locator("textarea").fill("Черновик маршрута");
  await page.evaluate(async () => { fixture.teams[1].name="Эфир"; fixture.publishTeams(); await tick(); });
  assert.equal(await form.locator("textarea").inputValue(),"Черновик маршрута");
  assert.ok(await teams.getByRole("checkbox",{name:"Эфир",exact:true}).isChecked());
  await form.getByText("Параметры задачи",{exact:true}).click();
  await form.getByLabel("Зал A").check();
  await send("Две команды, один холл");
  await create.click();
  await teams.getByRole("checkbox",{name:"TC",exact:true}).uncheck();
  await send("Из дашборда без команды");
  assert.deepEqual(await page.evaluate(() => fixture.writes.filter(x => x.path === "/api/tasks").map(({body}) => [body.teamIds,body.hallIds])),[[[],[]],[[42,45],[15]],[[],[]]]);
  assert.equal(await page.locator("[data-nav=teamInbox]").count(),0);
  await page.evaluate(() => { fixture.task.teamIds=[41,42]; fixture.task.teamIntake={accepted:1,rejected:0,pending:1,total:2}; });
  await page.locator('[data-open-task="7"]').click();
  await page.locator(".task-detail-teams").waitFor();
  assert.match(await page.locator(".task-detail-teams").textContent(),/TC · Эфир/);
  const review = page.getByRole("region",{name:"Решения менеджеров"});
  assert.ok(await review.getByText("Ожидаются решения").isVisible());
  assert.equal(await review.getByRole("progressbar").getAttribute("aria-valuetext"),"1 из 2");
  await page.evaluate(async () => { fixture.task.teamIds=[]; fixture.task.teamIntake={accepted:0,rejected:2,pending:0,total:2}; fixture.publishTeams(); await tick(); });
  assert.match(await page.locator(".task-detail-teams").textContent(),/Без команды/);
  assert.ok(await review.getByText("Все отклонили").isVisible());
  assert.equal(await review.locator(".intake-rejected").textContent(),"Отклонили: 2");
  await page.evaluate(async () => { fixture.task.teamIntake={accepted:0,rejected:0,pending:0,total:0}; fixture.publishTeams(); await tick(); });
  assert.ok(await review.getByText("Нет менеджеров для разбора").isVisible());
  assert.equal(await review.getByRole("progressbar").count(),0);
  await page.evaluate(async () => { fixture.task.authorId=2; fixture.publishTeams(); await tick(); });
  assert.equal(await review.count(),0);
});

test("inbox reviews are personal and multiple managers can add different teams without claiming the task", async t => {
  const db = {
    teams:[{id:51,name:"Пресса",version:1,canManage:false},{id:52,name:"Логистика",version:1,canManage:false}],
    tasks:[{id:7,description:"Открыть двери",status:"queued",teamIds:[]},{id:8,description:"Разложить схемы",status:"in_progress",teamIds:[]}],
    revision:1, reviews:new Map(), claims:new Map(), versions:new Map(), writes:[], answers:new Map(),
  };
  async function manager(id) {
    const page = await workspace(t);
    await page.exposeFunction("inboxAPI",(path,method,raw,key) => {
      const url = new URL(path,"http://127.0.0.1"), view = url.searchParams.get("view");
      const reviewed = task => db.reviews.get(id + "/" + task.id);
      if (url.pathname === "/api/bootstrap") return {directory:true,revision:"inbox-"+db.revision,teams:db.teams,pending:db.tasks.filter(task => !reviewed(task)).length};
      if (url.pathname === "/api/team-inbox") return {tasks:db.tasks.filter(task => !!reviewed(task) === (view === "reviewed")).map(task => ({...task,myReview:reviewed(task) ?? null,
        reviewVersion:"1:"+(db.versions.get(id+"/"+task.id)||0),myTeamIds:db.claims.get(id+"/"+task.id)||[],
        curatedTeamIds:task.curated||[],otherTeamIds:[...new Set([...(task.curated||[]),...[...db.claims].filter(([key])=>key.endsWith("/"+task.id)&&key!==id+"/"+task.id).flatMap(([,teams])=>teams)])]}))};
      if (method === "POST") {
        const match = url.pathname.match(/^\/api\/team-inbox\/(\d+)\/(take|reject)$/);
        if (!match) throw Error("Unexpected route: "+url.pathname);
        const task = db.tasks.find(task => task.id === Number(match[1])), body=JSON.parse(raw);
        db.writes.push({actor:id,id:task.id,action:match[2],body,key});
        if (!db.answers.has(key)) {
          const person=id+"/"+task.id;
          if (body.reviewVersion!=="1:"+(db.versions.get(person)||0)) throw new Error("Missing current reviewVersion");
          db.versions.set(person,1+(db.versions.get(person)||0));
          db.claims.set(person,match[2]==="take"?body.teamIds:[]);
          task.teamIds=[...new Set([...(task.curated||[]),...[...db.claims].filter(([key])=>key.endsWith("/"+task.id)).flatMap(([,teams])=>teams)])].sort((a,b)=>a-b);
          db.reviews.set(id+"/"+task.id,match[2]);
          db.answers.set(key,{ok:true}); db.revision++;
        }
        return db.answers.get(key);
      }
    });
    await page.evaluate(async id => {
      fixture.boot.user={id,name:"Менеджер "+id,roles:["manager"]};
      fixture.intercept=async (url,opt) => {
        if (url.pathname !== "/api/bootstrap" && !url.pathname.startsWith("/api/team-inbox")) return;
        const result=await inboxAPI(url.href,opt.method || "GET",opt.body || "",opt.headers["Idempotency-Key"] || "");
        if (result.directory) return Response.json({...fixture.boot,revision:result.revision,teams:result.teams,teamInboxPending:result.pending});
        if (fixture.loseAnswer && opt.method === "POST") { fixture.loseAnswer=false; throw new TypeError("Локальная потеря ответа"); }
        return Response.json(result);
      };
      await tick();
    },id);
    await page.getByRole("button",{name:"На разбор",exact:true}).click();
    await page.locator(".team-inbox-row").first().waitFor();
    return page;
  }
  const [a,b]=await Promise.all([manager(1),manager(2)]);
  const row=(page,id) => page.locator('[data-inbox-task="'+id+'"]');
  const dialog=page => page.locator("#team-pickup-form");
  const button=(page,id,name) => row(page,id).getByRole("button",{name,exact:true});
  const take = "Принять";
  assert.equal(await a.locator(".team-inbox-count").textContent(),"2");
  await a.getByRole("button",{name:"Уведомления",exact:true}).click();
  const notice=a.locator(".inbox-notification");
  assert.ok(await notice.getByText("Ждут вашего решения: 2").isVisible());
  await notice.click();
  await row(a,7).waitFor();
  await button(b,7,take).click();
  await dialog(b).getByRole("checkbox",{name:"Логистика"}).check();
  await button(a,7,take).click();
  await dialog(a).getByRole("checkbox",{name:"Пресса"}).check();
  await dialog(a).getByRole("button",{name:take}).click();
  await row(a,7).waitFor({state:"detached"});
  db.teams.push({id:53,name:"Звуковая служба",version:1,canManage:false}); db.revision++;
  await b.evaluate(() => tick());
  assert.equal(await b.locator(".team-inbox-count").textContent(),"2");
  assert.ok(await dialog(b).getByRole("checkbox",{name:"Пресса Уже включена другим решением"}).isEnabled());
  assert.ok(!await dialog(b).getByRole("checkbox",{name:"Пресса Уже включена другим решением"}).isChecked());
  assert.ok(await dialog(b).getByRole("checkbox",{name:"Логистика",exact:true}).isChecked());
  await dialog(b).getByRole("checkbox",{name:"Звуковая служба"}).check();
  await b.evaluate(() => { fixture.loseAnswer=true; });
  await dialog(b).getByRole("button",{name:take}).click();
  await dialog(b).getByRole("alert").getByText("Сервер не подтвердил решение.",{exact:false}).waitFor();
  await b.evaluate(() => tick());
  await dialog(b).getByRole("button",{name:"Повторить отправку"}).click();
  await dialog(b).waitFor({state:"hidden"});
  await button(a,8,"Отклонить").click();
  await a.getByText("Все задачи разобраны").waitFor();
  await b.evaluate(() => tick());
  assert.ok(await button(b,8,take).isVisible());
  assert.equal(await b.locator(".team-inbox-count").textContent(),"1");
  await a.getByRole("button",{name:"Просмотренные"}).click();
  await row(a,7).waitFor();
  assert.match(await row(a,7).locator(".inbox-team-links").textContent(),/Пресса · Логистика · Звуковая служба/);
  assert.ok(await row(a,8).getByText("Отклонено вами").isVisible());
  await button(a,7,"Изменить решение").click();
  assert.ok(await dialog(a).getByRole("checkbox",{name:"Пресса",exact:true}).isChecked());
  const shared=dialog(a).getByRole("checkbox",{name:"Логистика Уже включена другим решением"});
  assert.ok(await shared.isEnabled());
  assert.ok(!await shared.isChecked());
  await shared.check();
  await dialog(a).getByRole("checkbox",{name:"Пресса",exact:true}).uncheck();
  await dialog(a).getByRole("button",{name:"Сохранить",exact:true}).click();
  await dialog(a).waitFor({state:"hidden"});
  await button(a,7,"Изменить решение").click();
  assert.ok(await dialog(a).getByRole("checkbox",{name:"Логистика Уже включена другим решением"}).isChecked());
  await dialog(a).getByRole("button",{name:"Отклонить",exact:true}).click();
  await row(a,7).getByText("Отклонено вами").waitFor();
  assert.deepEqual(db.tasks[0].teamIds,[52,53]);
  // Other teams have already taken this task. A manager can still reconsider their own refusal.
  db.tasks[1].teamIds=db.tasks[1].curated=db.teams.map(team => team.id); db.revision++;
  await a.evaluate(() => tick());
  await button(a,8,"Изменить решение").click();
  await dialog(a).getByRole("checkbox",{name:"Пресса"}).check();
  await dialog(a).getByRole("button",{name:"Сохранить"}).click();
  await row(a,8).getByText("Принято вами").waitFor();
  assert.deepEqual(db.writes.map(x=>[x.actor,x.id,x.action,x.body]),[
    [1,7,"take",{teamIds:[51],reviewVersion:"1:0"}],[2,7,"take",{teamIds:[52,53],reviewVersion:"1:0"}],[2,7,"take",{teamIds:[52,53],reviewVersion:"1:0"}],[1,8,"reject",{reviewVersion:"1:0"}],[1,7,"take",{teamIds:[52],reviewVersion:"1:1"}],[1,7,"reject",{reviewVersion:"1:2"}],[1,8,"take",{teamIds:[51],reviewVersion:"1:1"}],
  ]);
  assert.equal(db.writes[1].key,db.writes[2].key);
  assert.ok(db.writes[1].key);
  await b.evaluate(() => tick());
  await button(b,8,take).click();
  assert.ok(await dialog(b).getByRole("checkbox",{name:"Пресса Закреплена в дашборде"}).isEnabled());
  await button(a,7,"Изменить решение").click();
  await dialog(a).getByRole("checkbox",{name:"Пресса"}).check();
  db.versions.set("1/7",db.versions.get("1/7")+1); db.revision++;
  await a.evaluate(() => tick());
  assert.ok(await dialog(a).getByRole("button",{name:"Сохранить"}).isDisabled());
  await dialog(a).getByRole("button",{name:"Обновить данные"}).click();
  await dialog(a).getByRole("button",{name:"Обновить данные"}).waitFor({state:"hidden"});
  assert.ok(!await dialog(a).getByRole("checkbox",{name:"Пресса"}).isChecked());
  await b.evaluate(async () => { fixture.boot.user.roles=["organizer"]; await tick(); });
  await b.getByRole("heading",{name:"Все задачи",exact:true}).waitFor();
  assert.equal(await b.locator("[data-nav=teamInbox], #team-inbox-results, #modal[open]").count(),0);
});

test("an authorised author can correct a terminal status and rechecks a concurrent update", async t => {
  const page = await workspace(t);
  await page.evaluate(() => {
    Object.assign(fixture.task,{status:"done",generation:3,canSetStatus:true,assignments:[],completion:null,history:[]});
    fixture.writes=[];
    fixture.intercept=(url,options)=>{
      if(url.pathname!=="/api/tasks/7/status"||options.method!=="POST")return null;
      const body=JSON.parse(options.body);fixture.writes.push(body);
      if(fixture.writes.length===1){
        Object.assign(fixture.task,{generation:4,status:"cancelled"});
        return Response.json({error:"Статус изменился."},{status:409});
      }
      Object.assign(fixture.task,{status:body.status,generation:5,history:[{event:"Статус исправлен",actorId:1,data:{from:"cancelled",to:body.status,reason:body.reason}}],
         completion:{kind:"corrected",actorId:1,createdAt:"2026-01-01T10:00:00Z"}});
      return Response.json(fixture.task);
    };
  });
  await page.locator('.board-card[data-open-task="7"]').click();
  await page.getByRole("button",{name:/Изменить статус/}).click();
  const form=page.locator("#task-status-form");
  assert.deepEqual(await form.locator("select option").evaluateAll(els=>els.map(e=>e.value)),["queued","in_progress","done","cancelled"]);
  await form.getByLabel("Новый статус").selectOption("in_progress");
  await form.getByLabel(/Комментарий/).fill("Отметили раньше времени");
  await form.getByRole("button",{name:"Сохранить статус"}).click();
  await page.waitForFunction(()=>document.querySelector("#task-status-form select")?.value==="cancelled");
  assert.equal(await form.getByLabel(/Комментарий/).inputValue(),"Отметили раньше времени");
  assert.ok(await form.getByRole("button",{name:"Сохранить статус"}).isDisabled());
  await form.getByLabel("Новый статус").selectOption("done");
  await form.getByRole("button",{name:"Сохранить статус"}).click();
  await page.locator("#task-detail .status.done").waitFor();
  assert.match(await page.locator("#task-completion").innerText(),/Статус исправил/);
  const writes=await page.evaluate(()=>fixture.writes);
  assert.deepEqual(writes.map(r=>[r.expectedStatus,r.status,r.generation]),[["done","in_progress",3],["cancelled","done",4]]);
  assert.equal(writes[1].reason,"Отметили раньше времени");
});

test("task text editor preserves a draft across a conflict and leaves the hall check reference intact", async t => {
  const page=await workspace(t);
  const source="Проверка Shemplo #tid8 · зал D";
  await page.evaluate(source=>{
    Object.assign(fixture.task,{title:"Принести кабель",description:"Принести кабель\nНа стойку\n\n"+source,
      editableDescription:"Принести кабель\nНа стойку",descriptionSource:source,textVersion:2,canEditText:true});
    fixture.textWrites=[];
    fixture.intercept=(url,options)=>{
      if(url.pathname!=="/api/tasks/7/text"||options.method!=="POST") return null;
      const body=JSON.parse(options.body);fixture.textWrites.push(body);
      if(fixture.textWrites.length===1){
        Object.assign(fixture.task,{title:"Уточнить кабель",editableDescription:"Уточнить кабель\nСпросить у стойки",textVersion:3});
        return Response.json({error:"Текст изменился."},{status:409});
      }
      Object.assign(fixture.task,{title:body.title,description:body.description+"\n\n"+source,editableDescription:body.description,textVersion:4});
      return Response.json(fixture.task);
    };
  },source);
  await page.locator('.board-card[data-open-task="7"]').click();
  await page.locator("#task-detail").waitFor();
  assert.equal(await page.getByRole("button",{name:"Изменить текст",exact:true}).count(),1);
  await page.getByRole("button",{name:"Изменить текст",exact:true}).click();
  const form=page.locator("#task-text-form");
  assert.equal(await form.getByLabel("Название",{exact:true}).inputValue(),"Принести кабель");
  assert.equal(await form.getByLabel("Описание",{exact:true}).inputValue(),"На стойку");
  assert.match(await form.innerText(),/Проверка Shemplo/);
  await form.getByLabel("Название",{exact:true}).fill("Подключить кабель");
  await form.getByLabel("Описание",{exact:true}).fill("В лектории");
  await form.getByRole("button",{name:"Сохранить текст",exact:true}).click();
  await form.getByText("Уточнить кабель",{exact:true}).waitFor();
  assert.equal(await form.getByLabel("Описание",{exact:true}).inputValue(),"В лектории");
  await form.getByRole("button",{name:"Сохранить мою версию",exact:true}).click();
  await page.locator('#modal[data-kind="task"]').waitFor();
  assert.match(await page.locator("#modal h2").innerText(),/Подключить кабель/);
  assert.match(await page.locator("#task-detail").innerText(),/Проверка Shemplo #tid8/);
  const requests=await page.evaluate(()=>fixture.textWrites);
  assert.deepEqual(requests.map(r=>r.expectedTextVersion),[2,3]);
  assert.equal(requests[1].description,"Подключить кабель\nВ лектории");
  assert.equal(requests[1].title,"Подключить кабель");
});

test("status changes target the real task from team lists, hall rows, the pool and the intake queue", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    const make = (id,extra) => ({...fixture.task,id,title:"Поручение "+id,generation:2,canSetStatus:true,canAssign:false,...extra});
    fixture.items=[make(7,{}),make(8,{canSetStatus:false}),make(10,{groupId:9,hallId:31}),make(11,{groupId:9,hallId:32})];
    fixture.boot.teams=[{id:50,name:"Команда теста",version:1,canManage:true}];
    fixture.boot.tags=[{id:31,kind:"hall",name:"Холл А"},{id:32,kind:"hall",name:"Холл Б"}];
    fixture.writes=[];
    fixture.intercept=(url,options)=>{
      const list=fixture.items;
      if(url.pathname==="/api/tasks")return Response.json({tasks:list});
      if(url.pathname==="/api/volunteers")return Response.json({volunteers:[{id:20,name:"Волонтёр",managerId:1,available:true,tasks:[list[0],list[1]]}]});
      if(url.pathname==="/api/team-inbox")return Response.json({tasks:list.slice(0,2)});
      const item=list.find(task=>url.pathname==="/api/tasks/"+task.id || url.pathname==="/api/tasks/"+task.id+"/status");
      if(!item)return;
      if(options.method==="POST"){
        const body=JSON.parse(options.body);fixture.writes.push({id:item.id,...body});
        Object.assign(item,{status:body.status,generation:item.generation+1});
        fixture.boot.revision="write-"+fixture.writes.length;
      }
      return Response.json({...item,siblings:item.groupId?list.filter(h=>h.groupId===item.groupId):[]});
    };
    fixture.boot.revision="direct-2";await tick();
  });
  const control=(root,id)=>root.locator('[data-action=edit-task-status][data-id="'+id+'"]');
  const dialog=page.locator("#modal"), form=dialog.locator("#task-status-form");
  const save=async(root,id,to)=>{
    await control(root,id).click();
    await form.getByLabel("Новый статус").selectOption(to);
    await form.getByRole("button",{name:"Сохранить статус"}).click();
    await form.waitFor({state:"hidden"});
  };
  const board=page.locator("#tasks-results");
  assert.equal(await control(board,8).count(),0);
  assert.equal(await board.locator(".task-row:has([data-open-task-group]) .task-status-control").count(),0);
  await page.locator("[data-team-dashboard='50']").click();
  await save(board,7,"done");
  await page.waitForFunction(()=>document.querySelector('.board-column[data-status=done] [data-id="7"]')===document.activeElement);
  assert.equal(await dialog.isVisible(),false);
  await page.getByRole("button",{name:"Доска",exact:true}).click();
  await save(board,7,"queued");
  await board.locator("[data-open-task-group]").click();
  const halls=dialog.locator(".task-group-halls");
  await save(halls,10,"in_progress");
  assert.ok(await halls.isVisible());
  assert.equal(await control(halls,10).getAttribute("class").then(c=>c.includes("in_progress")),true);
  assert.ok(await control(halls,10).evaluate(e=>e===document.activeElement));
  await halls.locator('[data-open-task="11"]').click();
  await dialog.locator('[data-task-section="halls"] > summary').click();
  await control(dialog.locator(".siblings"),10).click();
  await page.keyboard.press("Escape");
  assert.ok(await control(dialog.locator(".siblings"),10).evaluate(e=>e===document.activeElement));
  assert.equal(await dialog.locator("#task-detail").getAttribute("data-task-id"),"11");
  await dialog.getByRole("button",{name:"Закрыть",exact:true}).click();
  await page.locator("[data-team-tab=volunteers]").click();
  const pool=page.locator("#volunteers-results");
  await save(pool.locator("[data-person-id='20']"),7,"in_progress");
  assert.equal(await dialog.isVisible(),false);
  assert.equal(await control(pool,8).count(),0);
  await pool.getByRole("button",{name:"По задачам"}).click();
  await save(pool.locator('[data-team-id="7"] .pool-team-heading'),7,"queued");
  await page.locator("#sidebar [data-nav=teamInbox]").click();
  const inbox=page.locator("#team-inbox-results");
  assert.equal(await control(inbox,8).count(),0);
  await save(inbox,7,"in_progress");
  assert.ok(await inbox.isVisible());
  assert.deepEqual(await page.evaluate(()=>fixture.writes.map(t=>[t.id,t.status])),
    [[7,"done"],[7,"queued"],[10,"in_progress"],[7,"in_progress"],[7,"queued"],[7,"in_progress"]]);
  assert.equal(await page.locator("button button").count(),0);
});

test("questions can reopen in place, keep drafts and use the fresh resolution version for each decision", async t => {
  const page=await workspace(t);
  await page.evaluate(async()=>{
    const make=(id,controllerId,state)=>({id,taskId:7,controllerId,state,resolutionVersion:3,blocking:true,
      messages:[{authorId:controllerId,body:"История "+id}]});
    fixture.questions=[make(5,1,"closed"),make(6,1,"open"),make(9,99,"closed")];
    fixture.writes=[];fixture.intercept=(url,options)=>{
      if(url.pathname==="/api/tasks/7")return Response.json({...fixture.task,questions:fixture.questions,
        blocked:fixture.questions.some(q=>q.id===5 && q.state!=="closed")});
      const match=url.pathname.match(/^\/api\/questions\/(\d+)\/(reopen|close)$/);
      if(!match)return;
      const q=fixture.questions.find(q=>q.id===Number(match[1])), body=JSON.parse(options.body);
      fixture.writes.push({action:match[2],body,key:options.headers["Idempotency-Key"]});
      if(match[2]==="reopen" && fixture.drop) {fixture.drop=false;throw new Error("offline");}
      if(match[2]==="close" && fixture.conflict){fixture.conflict=false;q.resolutionVersion+=2;return Response.json({error:"Конфликт версий"},{status:409});}
      if(body.expectedVersion!==q.resolutionVersion)return Response.json({error:"Неактуальное решение"},{status:409});
      q.state=match[2]==="reopen"?"open":"closed";q.resolutionVersion++;
      if(body.body)q.messages.push({authorId:1,body:body.body});
      fixture.boot.revision="question-"+fixture.writes.length;
      return Response.json(q);
    };
    fixture.drop=true;fixture.boot.revision="q2";await tick();
  });
  await page.locator('[data-nav=questions][data-box=incoming]').click();
  const results=page.locator("#questions-results");
  const q=(root,id)=>root.locator('[data-question="'+id+'"]');
  const reopen=root=>q(root,5).getByRole("button",{name:"Возобновить обсуждение"});
  assert.equal(await q(results,9).getByRole("button",{name:"Возобновить обсуждение"}).count(),0);
  await q(results,6).locator("textarea").fill("Несданный ответ на другой вопрос");
  await reopen(results).click();
  await page.getByText("offline",{exact:true}).waitFor();
  await reopen(results).click();
  await q(results,5).locator("textarea").waitFor();
  assert.ok(await q(results,5).getByText("Блокирует работу").isVisible());
  assert.equal(await q(results,6).locator("textarea").inputValue(),"Несданный ответ на другой вопрос");
  assert.ok(await q(results,5).getByText("История 5").isVisible());
  await q(results,5).locator("[data-open-task]").click();
  const detail=page.locator("#task-detail");
  await detail.locator('[data-task-section="question-6"] > summary').click();
  await q(detail,6).locator("textarea").fill("Личный черновик в карточке");
  await detail.locator('[data-task-section="question-5"] > summary').click();
  await q(detail,5).getByRole("button",{name:"Разблокировать"}).click();
  const form=page.locator("#close-question-form");
  await form.locator("textarea").fill("Проверили ещё раз");
  await page.evaluate(()=>fixture.conflict=true);
  await form.getByRole("button",{name:"Снять блокировку"}).click();
  await form.getByRole("alert").waitFor();
  assert.equal(await form.locator("textarea").inputValue(),"Проверили ещё раз");
  await form.getByRole("button",{name:"Снять блокировку"}).click();
  await detail.locator('[data-task-section="resolved"] > summary').click();
  await q(detail,5).getByText("Проверили ещё раз").waitFor();
  await reopen(detail).click();
  await q(detail,5).locator("textarea").waitFor();
  assert.ok(await detail.locator(".task-blocker-banner").isVisible());
  assert.deepEqual(await q(detail,5).locator(".message-body").allTextContents(),["История 5","Проверили ещё раз"]);
  assert.equal(await q(detail,6).locator("textarea").inputValue(),"Личный черновик в карточке");
  const writes=await page.evaluate(()=>fixture.writes);
  assert.deepEqual(writes.map(r=>[r.action,r.body.expectedVersion]),[["reopen",3],["reopen",3],["close",4],["close",6],["reopen",7]]);
  assert.equal(writes[0].key,writes[1].key);
  assert.notEqual(writes[2].key,writes[3].key);
  await page.keyboard.press("Escape");
  const other=q(results,9).getByRole("button",{name:"Возобновить обсуждение"});
  await page.evaluate(async()=>{fixture.boot.user.roles=["admin"];fixture.boot.revision="resolution-admin";await tick();});
  assert.ok(await other.isVisible());
  await page.evaluate(async()=>{fixture.boot.user.roles=["organizer"];fixture.boot.revision="resolution-peer";await tick();});
  assert.equal(await other.count(),0);
  assert.equal(await q(results,6).locator("textarea").inputValue(),"Несданный ответ на другой вопрос");
});

test("a delayed status conflict cannot reopen an editor, uncertain status retries keep their receipt, and polling revokes permission", async t => {
  const page=await workspace(t);
  await page.evaluate(async()=>{
    Object.assign(fixture.task,{canSetStatus:true,generation:4,canAssign:false});
    fixture.writes=[];
    fixture.intercept=(url,options)=>{
      if(url.pathname!=="/api/tasks/7/status")return;
      const body=JSON.parse(options.body);fixture.writes.push({body,key:options.headers["Idempotency-Key"]});
      if(fixture.writes.length===1)return new Promise(resolve=>{fixture.release=()=>resolve(Response.json({error:"Конфликт"},{status:409}));});
      if(fixture.writes.length===2)throw new Error("Прервано соединение");
      Object.assign(fixture.task,{status:body.status,generation:5});fixture.boot.revision="direct-done";
      return Response.json(fixture.task);
    };
    fixture.boot.revision="direct-late";await tick();
  });
  const control=page.locator("#tasks-results .task-row-status"), form=page.locator("#task-status-form");
  await control.click();
  await form.getByLabel("Новый статус").selectOption("done");
  await form.getByRole("button",{name:"Сохранить статус"}).click();
  await page.waitForFunction(()=>typeof fixture.release==="function");
  await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Создать задачу",exact:true}).click();
  const draft=page.locator("#create-task-form textarea");await draft.fill("Другой черновик");
  await page.evaluate(async()=>{fixture.release();await new Promise(r=>setTimeout(r,0));});
  assert.equal(await draft.inputValue(),"Другой черновик");
  assert.ok(await draft.evaluate(node=>node===document.activeElement));
  await page.keyboard.press("Escape");
  await control.click();
  await form.getByLabel("Новый статус").selectOption("in_progress");
  await form.getByLabel(/Комментарий/).fill("Отправить один раз");
  await form.getByRole("button",{name:"Сохранить статус"}).click();
  await form.getByRole("button",{name:"Повторить сохранение"}).click();
  await page.locator('.board-column[data-status="in_progress"] .task-row-status').waitFor();
  const writes=await page.evaluate(()=>fixture.writes);
  assert.deepEqual(writes[1],writes[2]);
  assert.ok(writes[1].key);
  await control.click();
  await page.evaluate(async()=>{fixture.task.canSetStatus=false;fixture.boot.revision="denied";await tick();});
  assert.equal(await page.locator("#modal[open], .task-row-status").count(),0);
  assert.ok(await page.locator('.board-card[data-open-task="7"]').evaluate(node=>node===document.activeElement));
});

async function shiftWorkspace(t) {
  const page = await dashboardFixture(t);
  await page.evaluate(async () => {
    const f = fixture;
    f.teams[0].taskIds = [71];
    f.teams[1].taskIds = [71,72,73,74];
    f.boot.tags = [{id:11,kind:"hall",name:"Зал А"},{id:12,kind:"hall",name:"Зал Б"}];
    const task = (id,status,extra={}) => ({...f.task,id,status,generation:1,canSetStatus:true,title:`Поручение ${id}`,...extra});
    f.tasks = [task(71,"done",{groupId:9,hallId:11}), task(72,"queued",{groupId:9,hallId:12}),
      task(73,"done"), task(74,"cancelled"), task(75,"done")];
    const archived = new Map();
    const previous = f.intercept;
    f.intercept = async (url,options) => {
      const params = url.searchParams;
      if (url.pathname === "/api/tasks") {
        const team = f.teams.find(item => item.id === Number(params.get("teamId")));
        const completedFor = (task,team) => archived.get(`${team.id}/${task.id}`) === task.generation;
        let tasks = f.tasks.filter(task => !team || team.taskIds.includes(task.id));
        if (params.get("status")) tasks = tasks.filter(task => task.status === params.get("status"));
        if (params.get("shift") === "current") tasks = tasks.filter(task => {
          if (task.status !== "done") return true;
          const teams = team ? [team] : f.teams.filter(item => item.taskIds.includes(task.id));
          return !teams.length || teams.some(item => !completedFor(task,item));
        });
        return Response.json({tasks});
      }
      if (url.pathname === "/api/teams/42/close-shift") {
        const key = options.headers["Idempotency-Key"];
        f.writes.push({path:url.pathname,method:options.method,body:JSON.parse(options.body),key});
        let archivedCount = 0;
        for (const task of f.tasks.filter(task => task.status === "done" && f.teams[1].taskIds.includes(task.id))) {
          const link = `42/${task.id}`;
          if (archived.get(link) !== task.generation) archivedCount++;
          archived.set(link,task.generation);
        }
        f.publishTeams();
        return Response.json({archivedCount});
      }
      const item = f.tasks.find(task => url.pathname === `/api/tasks/${task.id}` || url.pathname === `/api/tasks/${task.id}/status`);
      if (!item) return previous(url,options);
      if (options.method === "POST") {
        const body = JSON.parse(options.body);
        f.writes.push({path:url.pathname,body});
        item.status = body.status;
        item.generation++;
        f.publishTeams();
      }
      return Response.json({...item,siblings:item.groupId ? f.tasks.filter(sibling => sibling.groupId === item.groupId) : [item]});
    };
    f.publishTeams(); await tick();
  });
  return page;
}

test("closing a team's shift removes completed hall work from the current view and keeps its accessible history", async t => {
  const page = await shiftWorkspace(t);
  const history = page.locator('[data-task-period="history"]'), current = page.locator('[data-task-period="current"]');
  const closeShift = page.locator('[data-action="close-team-shift"]'), confirm = page.locator("#close-team-shift-form");
  const card = id => page.locator(`.board-card[data-open-task="${id}"]`);
  const visibleIds = () => page.locator(".board-card").evaluateAll(rows => rows.map(row => Number(row.dataset.openTask)).sort((a,b) => a-b));
  assert.equal(await closeShift.count(),0);
  await page.locator('[data-team-dashboard="42"]').click();
  await closeShift.click();
  assert.match(await page.locator("#modal").textContent(),/LIVE/);
  await confirm.getByRole("button",{name:"Отмена"}).click();
  assert.equal(await page.evaluate(() => fixture.writes.length),0);
  await closeShift.click();
  await confirm.locator('[type="submit"]').click();
  await card(72).waitFor();
  assert.deepEqual(await visibleIds(),[72,74]);
  assert.deepEqual(await page.evaluate(() => fixture.writes.map(({path,method,body})=>[path,method,body])),[["/api/teams/42/close-shift","POST",{}]]);
  assert.match(await page.evaluate(() => fixture.writes[0].key),/^[a-f0-9]{32}$/);
  await history.click();
  await card(71).waitFor();
  for (const layout of ["Список","Доска"]) {
    await page.getByRole("button",{name:layout,exact:true}).click();
    assert.deepEqual(await visibleIds(),[71,73]);
    assert.equal(await page.locator('.board-column:not([data-status="done"]) .board-card').count(),0);
  }
  await page.locator('.board-column [data-action="edit-task-status"][data-id="73"]').click();
  const status = page.locator("#task-status-form");
  await status.getByLabel("Новый статус").selectOption("in_progress");
  await status.getByRole("button",{name:"Сохранить статус"}).click();
  await card(73).waitFor({state:"detached"});
  await current.click();
  await page.locator('.board-column[data-status="in_progress"] .board-card[data-open-task="73"]').waitFor();
  await page.locator('[data-team-dashboard="41"]').click();
  await card(71).waitFor();
  assert.equal(await closeShift.count(),0);
  await page.getByRole("button",{name:"Все задачи",exact:true}).click();
  await card(75).waitFor();
  await history.click();
  await card(71).waitFor();
  assert.deepEqual(await visibleIds(),[71,75]);
  assert.equal(await closeShift.count(),0);
  const paths = await page.evaluate(() => fixture.calls.filter(url => url.startsWith("/api/tasks?")));
  const params = paths.map(url => new URL(url,"http://127.0.0.1").searchParams);
  assert.ok(params.some(p=>p.get("teamId")==="42" && p.get("shift")==="current"));
  assert.ok(params.some(p=>p.get("teamId")==="42" && p.get("status")==="done" && !p.has("shift")));
  assert.ok(params.some(p=>!p.has("teamId") && p.get("status")==="done" && !p.has("shift")));
});

test("status filter finds individual hall tasks within a mixed publication", async t => {
  const page = await shiftWorkspace(t);
  await page.locator('[data-team-dashboard="42"]').click();
  await page.locator("[data-open-task-group]").waitFor();
  await page.locator(".board-filter-panel > summary").click();
  for (const [status,ids] of [["done",[71,73]],["queued",[72]],["cancelled",[74]],["in_progress",[]]]) {
    await page.locator(`[data-board-status="${status}"]`).click();
    const visible = await page.locator(".board-card").evaluateAll(rows => rows.map(row => Number(row.dataset.openTask)).sort((a,b) => a-b));
    assert.deepEqual(visible,ids,`wrong tasks for ${status}`);
  }
});

test("an interrupted shift close reuses its receipt, and revoking management dismisses an unconfirmed close", async t => {
  const page = await shiftWorkspace(t);
  await page.evaluate(() => {
    const f = fixture, original = f.intercept, receipts = new Map();
    f.closeAttempts = [];
    f.intercept = async (url,options) => {
      if (url.pathname !== "/api/teams/42/close-shift") return original(url,options);
      const key = options.headers["Idempotency-Key"];
      f.closeAttempts.push(key);
      if (receipts.has(key)) return Response.json(receipts.get(key));
      const response = await original(url,options);
      receipts.set(key,await response.clone().json());
      if (f.closeAttempts.length === 1) throw new TypeError("Ответ потерян");
      return response;
    };
  });
  await page.locator('[data-team-dashboard="42"]').click();
  const start = page.locator('[data-action="close-team-shift"]'), confirm = page.locator("#close-team-shift-form");
  const submit = confirm.locator('[type="submit"]');
  await start.click();
  await submit.click();
  await page.getByText("Ответ потерян",{exact:true}).waitFor();
  await confirm.getByRole("button",{name:"Отмена"}).click();
  await page.evaluate(async () => {
    fixture.tasks.push({...fixture.tasks.find(task=>task.id===73),id:76,title:"Свежий результат"});
    fixture.teams[1].taskIds.push(76);
    fixture.publishTeams(); await tick();
  });
  const newer = page.locator('.board-card[data-open-task="76"]');
  await newer.waitFor();
  await start.click();
  await submit.click();
  await confirm.waitFor({state:"hidden"});
  assert.ok(await newer.isVisible());
  const attempts = await page.evaluate(() => fixture.closeAttempts);
  assert.equal(attempts.length,2);
  assert.equal(attempts[0],attempts[1]);
  await start.click();
  await page.evaluate(async () => {
    fixture.teams[1].canManage=false; fixture.publishTeams(); await tick();
  });
  await confirm.waitFor({state:"hidden"});
  assert.equal(await start.count(),0);
  assert.equal(await page.evaluate(() => fixture.closeAttempts.length),2);
  await page.evaluate(async () => {
    fixture.boot.user.roles=["organizer"]; fixture.publishTeams(); await tick();
  });
  await page.locator('[data-task-period="history"]').click();
  await page.locator('.board-card[data-open-task="73"]').waitFor();
  assert.equal(await page.locator('[data-action="close-team-shift"]').count(),0);
});

test("notification actions keep arrivals unread and open the current task", async t => {
  const page = await workspace(t);
  await page.evaluate(async () => {
    fixture.boot.notifications = [{id:1, taskId:7, text:"Первое событие"}];
    fixture.boot.revision = "new-notice";
    fixture.intercept = (url, opts) => {
      if (url.pathname !== "/api/notifications/read") return;
      const ids = JSON.parse(opts.body).ids;
      if (!fixture.newer) {
        fixture.boot.notifications.unshift({id:2,taskId:7,text:"Позднее событие"});
        fixture.newer = true;
      }
      for (const notice of fixture.boot.notifications) if (ids.includes(notice.id)) notice.readAt = "2026-12-03T10:00:00Z";
      return Response.json({ok:true});
    };
    await tick();
  });
  await page.locator("#notification-button[data-unread]").click();
  await page.getByText("Прочитать все показанные").click();
  await page.locator(".notice-unread p").filter({hasText:"Позднее событие"}).waitFor();
  await page.locator(".notice-unread [data-action=notice-open]").click();
  await page.locator("#task-detail[data-task-id='7']").waitFor();
  await page.locator("#notification-button[data-unread]").waitFor({state:"detached"});
});
