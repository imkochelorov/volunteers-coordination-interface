// Runs the two packaged applications with an isolated Bot API and real SQLite files.
const assert = require("node:assert/strict");
const http = require("node:http");
const {createServer} = require("node:net");
const {spawn} = require("node:child_process");
const {once} = require("node:events");
const {mkdtempSync, writeFileSync, rmSync, existsSync} = require("node:fs");
const {randomUUID} = require("node:crypto");
const {join, resolve} = require("node:path");
const {tmpdir} = require("node:os");
const {setTimeout: delay} = require("node:timers/promises");
const {DatabaseSync} = require("node:sqlite");
const {chromium} = require("playwright");

const botRepo = resolve(process.env.SHEMPLO_REPO || join(__dirname, "../../../../volunteers-coordination-bot"));
const tracker = resolve(process.env.TRACKER_EXEC || join(__dirname, "../../../build/install/volunteers-coordination-interface/bin/volunteers-coordination-interface"));
const fixtureToken = "123456:loopback";
const room = -100900, topic = 17;
const halls = ["A","B","C","D","E"];
const technician = 2201;
const member = id => ({id, first_name:"Fixture", is_bot:false, username:"fixture" + id});
const chat = id => ({id, type:id < 0 ? "supergroup" : "private", title:"Fixture"});
const message = (id, dest, text, thread) => ({
  message_id:id, chat:chat(dest), date:1800000000, text, message_thread_id:thread,
});
async function until(description, predicate) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(50);
  }
  throw Error("Timed out: " + description);
}

function localTelegram() {
  let seq = 0, messageId = 100;
  const updates = [], cards = new Map(), previews = new Map(), unexpected = [];
  const acknowledgements = new Map(), messages = [];
  let personalSends = 0;
  const server = http.createServer(async (req, res) => {
    try {
      assert.ok(req.url.startsWith("/bot" + fixtureToken + "/"));
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      let result = true;
      switch (req.url.split("/").pop().toLowerCase()) {
        case "getupdates":
          await delay(70);
          result = updates.filter(u => u.update_id >= (body.offset || 0));
          break;
        case "answerinlinequery": previews.set(body.inline_query_id, body.results); break;
        case "sendmessage":
        case "editmessagetext": {
          const dest = Number(body.chat_id);
          if (dest === technician && req.url.toLowerCase().endsWith("/sendmessage") &&
              body.reply_markup?.inline_keyboard?.flat().some(b => b.callback_data?.startsWith("tr:accept:"))) {
            if (++personalSends === 1) {
              res.writeHead(429, {"Content-Type":"application/json"}).end(JSON.stringify({
                ok:false, error_code:429, description:"Too Many Requests", parameters:{retry_after:1},
              }));
              return;
            }
          }
          result = message(body.message_id || ++messageId, dest, body.text, body.message_thread_id);
          messages.push(result);
          if (body.reply_markup) {
            result.reply_markup = body.reply_markup;
            cards.set(dest, result);
          }
          break;
        }
        case "answercallbackquery": acknowledgements.set(body.callback_query_id, body); break;
        case "deletewebhook": case "deletemessage": case "setmessagereaction": break;
        default: throw Error("Unexpected Bot API method " + req.url.split("/").pop());
      }
      res.setHeader("Content-Type","application/json");
      res.end(JSON.stringify({ok:true,result}));
    } catch (e) {
      unexpected.push(String(e));
      res.writeHead(500).end();
    }
  });
  const put = update => updates.push({...update,update_id:++seq});
  function inline(id, from, query) {
    put({inline_query:{id,from:member(from),query,offset:""}});
    return until("inline result " + id, () => previews.get(id));
  }
  function tap(actor, text, id) {
    const card = cards.get(actor);
    const button = card.reply_markup.inline_keyboard.flat().find(b => b.callback_data?.endsWith("answer " + text));
    assert.ok(button, "button from actual bot keyboard: " + text);
    put({callback_query:{id, chat_instance:"local", from:member(actor), data:button.callback_data, message:card}});
  }
  function press(id, actor, card, button) {
    put({callback_query:{id, chat_instance:"local", from:member(actor), data:button.callback_data, message:card}});
    return until("callback receipt " + id, () => acknowledgements.get(id));
  }
  return {server, put, inline, tap, press, cards, messages, unexpected, get personalSends() { return personalSends; }};
}

async function login(browser, origin, loginName, password, errors) {
  const ctx = await browser.newContext({viewport:{width:1280,height:900}});
  await ctx.route("**/*", route => route.request().url().startsWith(origin+"/") ? route.continue() : route.abort());
  const page = await ctx.newPage();
  page.on("pageerror", e => errors.push(String(e)));
  page.setDefaultTimeout(15000);
  await page.goto(origin);
  await page.locator("[name=login]").fill(loginName);
  await page.locator("[name=password]").fill(password);
  await page.locator("button[type=submit]").click();
  return page;
}

async function personalAssignment(telegram, dispatcher, author, volunteerId, privateValues) {
  // The dispatcher shares the one-time link privately. Feed the command into the
  // isolated Bot API instead of following the external t.me URL.
  await dispatcher.locator('[data-nav="volunteers"]').click();
  const actions = dispatcher.locator('.volunteer-actions[data-person="'+volunteerId+'"]');
  await actions.locator("summary").click();
  await actions.locator('[data-action="connect-volunteer"]').click();
  const link = new URL(await dispatcher.locator(".link-result a").getAttribute("href"));
  assert.equal(link.hostname, "t.me");
  assert.equal(link.pathname, "/fixture_bot");
  const start = link.searchParams.get("start");
  assert.match(start, /^tr_[a-zA-Z0-9_-]+$/);
  privateValues.push(start);
  telegram.put({message:{...message(60,technician,"/start " + start),from:member(technician),
    entities:[{type:"bot_command",offset:0,length:6}]}});
  await until("welcome to the linked private chat", () => telegram.messages.some(m =>
    m.chat.id === technician && /подключ[её]н/i.test(m.text)));
  await dispatcher.keyboard.press("Escape");
  await dispatcher.locator('[data-nav="tasks"][data-scope="all"]').first().click();
  await dispatcher.locator('.task-row-assign[data-id="1"]').click();
  await dispatcher.getByRole("button", {name:"Назначить: Техник зала", exact:true}).click();

  const button = (card, label) => card?.reply_markup?.inline_keyboard.flat().find(b => b.text === label);
  const initial = await until("personal assignment with accept button", () => {
    const card = telegram.cards.get(technician);
    return button(card,"Взять в работу") && card;
  });
  assert.match(initial.text, /Проверить кабель проектора/);
  assert.match(initial.text, /HA-1\b/);
  assert.equal(telegram.personalSends, 2, "one rate limit, followed by a successful retry");
  assert.match(initial.text, /#tid1 · зал C/);
  assert.equal(button(initial,"Готово"), undefined);
  const accepted = await telegram.press("tech-accept", technician, initial, button(initial,"Взять в работу"));
  assert.ok(!accepted.show_alert, accepted.text);
  const active = await until("accepted card with completion button", () => {
    return telegram.messages.findLast(card => card.chat.id === technician &&
      card.message_id === initial.message_id && button(card,"Готово"));
  });
  assert.equal(active.message_id, initial.message_id);
  await author.locator("#task-detail .status.in_progress").waitFor();
  const done = button(active,"Готово");
  const closed = await telegram.press("tech-complete", technician, active, done);
  assert.ok(!closed.show_alert, closed.text);
  await author.locator("#task-detail .status.done").waitFor();
  const completion = author.locator("#task-completion");
  assert.match(await completion.innerText(), /Техник зала/);
  assert.match(await author.locator("#task-detail").innerText(), /#tid1 · зал C/);
  assert.ok((await author.locator("#modal").innerText()).includes("HA-1"));
  if (process.env.ASSIGNMENT_SCREENSHOT) await author.screenshot({path:resolve(process.env.ASSIGNMENT_SCREENSHOT)});
  await until("closed card in personal Telegram", () => {
    return telegram.messages.findLast(card => card.chat.id === technician &&
      card.message_id === initial.message_id && /Выполнена/.test(card.text) && !button(card,"Готово"));
  });
  // A second tap from the stale (cached) keyboard must not write a second completion.
  const secondTap = await telegram.press("tech-complete-again", technician, active, done);
  assert.ok(secondTap.show_alert, "the bot reports the stale action");
  const task = await (await author.request.get(new URL("/api/tasks/1", author.url()).href)).json();
  const completed = task.history.filter(e => e.event === "Задача выполнена");
  assert.equal(completed.length, 1);
  assert.equal(completed[0].actorId, volunteerId);
  assert.equal(task.status, "done");
  telegram.put({message:{...message(61,technician,"/tasks"),from:member(technician),
    entities:[{type:"bot_command",offset:0,length:6}]}});
  await until("private task list after completion", () => telegram.messages.some(m =>
    m.chat.id === technician && /Ваши задачи/.test(m.text) && /Выполнена/.test(m.text)));
  assert.ok(telegram.messages.filter(m => m.text.includes("Проверить кабель проектора"))
    .every(m => m.chat.id === technician), "personal assignment text stayed in the technician's chat");
  console.log("Private assignment delivery recovered after HTTP 429; author observed 'В процессе', then 'Выполнена' with the technician's name. One completion in history.");
}

async function volunteerPublishes(telegram, author) {
  const title = "Принести запасную рацию к сцене";
  telegram.put({message:{...message(190, technician, "/newtask " + title), from:member(technician)}});
  const getButton = (card,label) => card?.reply_markup?.inline_keyboard.flat().find(b=>b.text===label);
  const draft = await until("team picker",()=> {
    const card=telegram.cards.get(technician);
    return getButton(card,"Hall") && card;
  });
  await telegram.press("draft-hall",technician,draft,getButton(draft,"Hall"));
  const selected = await until("selected team",()=> {
    const card=telegram.cards.get(technician);
    return getButton(card,"✓ Hall") && card;
  });
  await telegram.press("stale-unscoped",technician,draft,getButton(draft,"В общий разбор"));
  await telegram.press("draft-tc",technician,selected,getButton(selected,"TC"));
  const both = await until("two selected teams",()=> {
    const card=telegram.cards.get(technician);
    return getButton(card,"✓ TC") && getButton(card,"✓ Hall") && card;
  });
  const publish=getButton(both,"Опубликовать (2)");
  await telegram.press("publish",technician,both,publish);
  await telegram.press("publish-again",technician,both,publish);
  const result = await until("numbered publication",()=> {
    const card=telegram.cards.get(technician);
    return card?.text.startsWith("Опубликовано · HA-") && card;
  });
  const origin=new URL(author.url()).origin;
  const rows=(await (await author.request.get(origin+"/api/tasks?q="+encodeURIComponent(title))).json()).tasks;
  assert.equal(rows.length,1);
  assert.ok(result.text.includes(rows[0].identifier));
  assert.equal(rows[0].teamIds.length,2);
  const csrf=(await (await author.request.get(origin+"/api/bootstrap")).json()).csrf;
  for (const action of ["claim","complete"]) {
    const response=await author.request.post(origin+"/api/tasks/"+rows[0].id+"/"+action,
      {headers:{"X-CSRF-Token":csrf},data:{}});
    assert.equal(response.status(),200);
  }
  await until("author receives completion without opening /tasks",()=>telegram.messages.some(m=>
    m.chat.id===technician && m.text.includes(rows[0].identifier) && /выполнена/i.test(m.text)));
  console.log("PASS linked volunteer publishes once to Hall and TC from Telegram. Card and tracker show the same number.");
}

async function observerNotifications(telegram, observer, author, privateValues) {
  await observer.locator('[data-nav="account"]:visible').first().click();
  await observer.locator('[data-action="connect-self"]').click();
  const link = new URL(await observer.locator(".link-result a").getAttribute("href"));
  const start = link.searchParams.get("start");
  privateValues.push(start);
  const chatId = 3311;
  telegram.put({message:{...message(501,chatId,"/start " + start),from:member(chatId)}});
  await until("observer account linked", () => telegram.messages.some(m =>
    m.chat.id === chatId && /подключ[её]н/i.test(m.text)));
  await observer.keyboard.press("Escape");
  const origin = new URL(author.url()).origin;
  const csrf = (await (await author.request.get(origin + "/api/bootstrap")).json()).csrf;
  async function mutate(path, body) {
    const response = await author.request.post(origin + "/api/" + path,
      {headers:{"X-CSRF-Token":csrf},data:body});
    assert.equal(response.status(),200);
    return response.json();
  }
  const task = (await mutate("tasks",{title:"Проверка оповещения наблюдателя"})).tasks[0];
  await observer.locator('[data-nav="tasks"][data-scope="all"]:visible').first().click();
  await observer.locator(`[data-open-task="${task.id}"]:visible`).first().click();
  const toggle = observer.locator('[data-action="watch-task"]');
  await toggle.click();
  await observer.locator('[data-action="watch-task"][aria-pressed=true]').waitFor();
  const button = (card, data) => card?.reply_markup?.inline_keyboard.flat().find(b => b.callback_data === data);
  telegram.put({message:{...message(502,chatId,"/menu"),from:member(chatId)}});
  const home = await until("private home screen", () => telegram.messages.findLast(m =>
    m.chat.id === chatId && button(m,"tr:list:0")));
  await telegram.press("watcher-list", chatId, home, button(home,"tr:list:0"));
  const list = await until("same message displays tasks", () => telegram.messages.findLast(m =>
    m.chat.id === chatId && m.message_id === home.message_id && button(m,"tr:open:" + task.id)));
  await mutate(`tasks/${task.id}/claim`,{});
  const notice = await until("observer task notification", () => telegram.messages.find(m =>
    m.chat.id === chatId && m.text.includes(task.identifier) && button(m,"tr:open:" + task.id)?.text === "Открыть задачу"));
  assert.notEqual(notice.message_id, list.message_id);
  await telegram.press("watcher-open",chatId,notice,button(notice,"tr:open:" + task.id));
  const opened = await until("notification opens task in canonical message", () =>
    telegram.messages.findLast(m => m.chat.id === chatId && m.message_id === home.message_id &&
      m.text.includes(task.identifier) && button(m,"nav:home") && !button(m,"tr:open:" + task.id)));
  await telegram.press("watcher-back-home",chatId,opened,button(opened,"nav:home"));
  await until("back at home", () => button(telegram.cards.get(chatId),"tr:list:0"));
  await toggle.click();
  await observer.locator('[data-action="watch-task"][aria-pressed=false]').waitFor();
  assert.ok(notice.text.length);
  console.log("PASS observer self-links Telegram, follows a task in the web UI, receives a change with a task button, and unsubscribes.");
}

async function moveVolunteer(telegram, manager, author, memberId, helperId) {
  const origin = new URL(author.url()).origin;
  const csrf = (await (await author.request.get(origin + "/api/bootstrap")).json()).csrf;
  async function create(description) {
    const response = await author.request.post(origin + "/api/tasks", {headers:{"X-CSRF-Token":csrf},data:{description}});
    assert.equal(response.status(),200);
    return (await response.json()).tasks[0];
  }
  const source = await create("Перенос столов в фойе");
  const target = await create("Доставка комплектов в лекторий");
  const detail = async id => (await (await author.request.get(origin + "/api/tasks/" + id)).json());
  const keyboard = (card,label) => card?.reply_markup?.inline_keyboard.flat().find(b => b.text === label);
  const privateCard = (task, action, changeFrom) => until(action + " #" + task.id, () =>
    telegram.messages.findLast(card => card.chat.id === technician && card.text.includes(task.description) &&
      keyboard(card,action) && (!changeFrom || keyboard(card,action).callback_data !== changeFrom.callback_data)));

  await manager.reload();
  await manager.locator(`.task-row-assign[data-id="${source.id}"]`).click();
  await manager.getByRole("button",{name:"Назначить: Техник зала",exact:true}).click();
  const first = await privateCard(source,"Взять в работу");
  assert.ok(!(await telegram.press("moving-accept",technician,first,keyboard(first,"Взять в работу"))).show_alert);
  const working = await privateCard(source,"Готово");
  const acceptedAt = (await detail(source.id)).assignments.find(p => p.volunteerId === memberId).acceptedAt;
  assert.ok(acceptedAt);
  await manager.locator(`.board-card[data-open-task="${source.id}"]`).click();
  await manager.locator('#task-detail [data-action="reassign-team"]').click();
  const editor = manager.locator("#team-editor-form");
  await editor.locator(`[name=volunteerIds][value="${helperId}"]`).check();
  await editor.getByRole("button",{name:"Сохранить состав"}).click();
  await manager.locator('#task-detail [data-action="reassign-team"]').waitFor();
  assert.equal((await detail(source.id)).assignments.find(p => p.volunteerId === memberId).acceptedAt,acceptedAt);
  const refreshed = await privateCard(source,"Готово",keyboard(working,"Готово"));
  await manager.keyboard.press("Escape");
  await manager.locator('[data-nav="volunteers"]').click();
  await manager.getByRole("button",{name:"По задачам",exact:true}).click();
  const crew = manager.locator(`[data-team-id="${source.id}"]`);
  await crew.waitFor();
  assert.equal(await crew.locator("[data-person-id]").count(),2);
  await crew.locator(`[data-action="transfer-volunteer"][data-id="${memberId}"]`).click();
  await editor.getByLabel("Новая задача").selectOption(String(target.id));
  await editor.getByRole("button",{name:"Перевести",exact:true}).click();
  await manager.locator(`[data-team-id="${target.id}"] [data-person-id="${memberId}"]`).waitFor();
  assert.equal(await crew.locator(`[data-person-id="${memberId}"]`).count(),0);
  const from = await detail(source.id);
  assert.deepEqual(from.assignments.map(p=>p.volunteerId),[helperId]);
  assert.equal(from.status,"queued");
  const assigned = await privateCard(target,"Взять в работу");
  assert.ok((await telegram.press("old-task-after-move",technician,refreshed,keyboard(refreshed,"Готово"))).show_alert);
  assert.equal((await detail(source.id)).status,"queued");
  assert.ok(!(await telegram.press("moved-accept",technician,assigned,keyboard(assigned,"Взять в работу"))).show_alert);
  const active = await privateCard(target,"Готово");
  assert.ok(!(await telegram.press("moved-complete",technician,active,keyboard(active,"Готово"))).show_alert);
  await author.reload();
  await author.locator(`.board-card[data-open-task="${target.id}"]`).click();
  await author.locator("#task-detail .status.done").waitFor();
  assert.match(await author.locator("#task-completion").innerText(),/Техник зала/);
  console.log("PASS manager edits team, preserves acceptance, transfers one volunteer between visible crews; old Telegram completion rejected, new task completed and observed by author.");
  async function correct(to, reason) {
    await author.locator('#task-detail [data-action="edit-task-status"]').click();
    const form=author.locator("#task-status-form");
    await form.getByLabel("Новый статус").selectOption(to);
    await form.getByLabel(/Комментарий/).fill(reason);
    await form.getByRole("button",{name:"Сохранить статус"}).click();
    await author.locator("#task-detail .status."+to).waitFor();
  }
  await correct("in_progress","Отметка о выполнении была преждевременной");
  const renewed = await privateCard(target,"Готово",keyboard(active,"Готово"));
  assert.ok((await telegram.press("stale-after-correction",technician,active,keyboard(active,"Готово"))).show_alert);
  assert.equal((await detail(target.id)).status,"in_progress");
  assert.ok(keyboard(renewed,"Готово"));
  await correct("done","Автор проверил результат на месте");
  assert.match(await author.locator("#task-completion").innerText(),/Статус исправил.*Автор проверки/);
  const finalTask=await detail(target.id);
  assert.deepEqual(finalTask.assignments.map(x=>x.volunteerId),[memberId]);
  assert.equal(finalTask.completion.kind,"corrected");
  assert.equal(finalTask.history.filter(e=>e.event==="Статус исправлен").length,2);
  console.log("PASS direct correction done → in_progress → done; original assignee retained, stale Telegram tap refused, new keyboard active on reopen, manual completion attributed to the author.");

  await author.keyboard.press("Escape");
  await author.locator('[data-nav="checks"]').click();
  const hall=author.locator('[data-check-id="1"] [data-hall="C"]');
  await hall.locator('[data-action="check-tasks"]').click();
  await author.locator('.board-card[data-open-task="1"]').click();
  const original=await detail(1);
  await author.getByRole("button",{name:"Изменить текст",exact:true}).click();
  const text=author.locator("#task-text-form");
  assert.ok(!(await text.getByLabel("Описание",{exact:true}).inputValue()).includes("#tid"));
  await text.getByLabel("Название",{exact:true}).fill("Подключить резервный кабель");
  await text.getByLabel("Описание",{exact:true}).fill("Проверить изображение на проекторе у входа");
  await text.getByRole("button",{name:"Сохранить текст",exact:true}).click();
  await author.locator("#task-detail .status.done").waitFor();
  const edited=await detail(1);
  assert.equal(edited.title,"Подключить резервный кабель");
  assert.equal(edited.descriptionSource,original.descriptionSource);
  assert.ok(edited.description.endsWith("\n\n"+original.descriptionSource));
  assert.equal(edited.generation,original.generation);
  assert.deepEqual(edited.assignments,original.assignments);
  await until("corrected text in existing personal Telegram card",()=>telegram.messages.some(m=>
    m.chat.id===technician && m.text.includes("Подключить резервный кабель")&&m.text.includes("#tid1")));
  await author.keyboard.press("Escape");
  await author.locator('[data-nav="checks"]').click();
  await hall.locator('[data-action="check-tasks"]').click();
  await author.locator('.board-card[data-open-task="1"]').getByText("Подключить резервный кабель",{exact:true}).waitFor();
  console.log("PASS task text corrected in place; hall reference, assignments and generation preserved. Author found the original task from the same hall, and its Telegram card received the new text.");
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(),"nerc-checks-"));
  const file = join(dir,"bot.sqlite");
  const password = randomUUID();
  const telegram = localTelegram();
  const children = [], errors = [];
  const privateValues = [password];
  let exposed = false;
  let browser, db, reservation;
  function launch(exe, args, vars) {
    const child = spawn(exe, args, {cwd:dir,env:{PATH:process.env.PATH,...vars}});
    const run = {child, output:"", done:once(child,"exit")};
    children.push(run);
    for (const stream of [child.stdout,child.stderr]) stream.on("data", data => {
      run.output = (run.output + data.toString()).slice(-16000);
      for (const value of privateValues) {
        if (run.output.includes(value)) {
          exposed = true;
          run.output = run.output.replaceAll(value,"[redacted]");
        }
      }
    });
    return run;
  }
  try {
    telegram.server.listen(0,"127.0.0.1");
    await once(telegram.server,"listening");
    writeFileSync(join(dir,"bot.yml"), "credentials:\n  botName: fixture_bot\n  token: '" + fixtureToken +
      "'\ndatabase:\n  filename: '" + file + "'\nevent:\n  name: Local event\n  groups:\n" +
      halls.map(h => "    - shortName: " + h + "\n      displayName: Hall " + h).join("\n") + "\n");
    const jdk = process.env.BOT_JAVA_HOME;
    assert.ok(jdk, "Set BOT_JAVA_HOME to a JDK 21");
    reservation = createServer();
    reservation.listen(0,"127.0.0.1");
    await once(reservation,"listening");
    const bridgePort = reservation.address().port;
    const secret = randomUUID();
    privateValues.push(secret);
    const web = launch(tracker, [], {JAVA_HOME:process.env.JAVA_HOME || jdk,TELEGRAM_MODE:"external",
      ADMIN_PASSWORD:password, PORT:"0", DATABASE_PATH:join(dir,"tracker.sqlite"),
      SHEMPLO_DATABASE_PATH:file,SHEMPLO_CHAT_ID:String(room),SHEMPLO_THREAD_ID:String(topic),
      SHEMPLO_BRIDGE_URL:"http://127.0.0.1:" + bridgePort,SHEMPLO_BRIDGE_SECRET:secret,SHEMPLO_BOT_USERNAME:"fixture_bot"});
    const origin = await until("tracker HTTP", () => web.output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]);
    await new Promise(resolve => reservation.close(resolve));
    launch(join(jdk,"bin/java"), ["-Dbot.configuration.file=" + join(dir,"bot.yml"),"-cp",
      join(botRepo,"target/test-classes") + require("node:path").delimiter + join(botRepo,"target/VCB.jar"),
      "ru.itmo.nerc.vcb.LoopbackBot",String(telegram.server.address().port)], {
        SHEMPLO_BRIDGE_PORT:String(bridgePort),TRACKER_BASE_URL:origin,SHEMPLO_BRIDGE_SECRET:secret});
    await until("Java schema", () => {
      if (!existsSync(file)) return false;
      if (!db) {
        db = new DatabaseSync(file);
        db.exec("PRAGMA busy_timeout=1000");
      }
      try {
        return db.prepare("SELECT name FROM sqlite_master WHERE name='chat_meta_information_unique_id'").get();
      } catch (error) {
        if (error.errcode === 5) return false; // SQLITE_BUSY while Java creates its schema.
        throw error;
      }
    });
    // Only the pre-event roster is seeded. The bot itself creates the check and writes every answer.
    const seed = db.prepare("INSERT INTO user(id,username,role,subscription_group,private_chat_id) VALUES(?,?,?,?,?)");
    seed.run(1000,"fixture1000","MODERATOR",null,1000);
    halls.forEach((h,i) => seed.run(1101+i,"fixture"+(1101+i),"PARTICIPANT",h,1101+i));

    assert.equal((await fetch(origin + "/api/hall-checks")).status,401);
    const setup = await fetch(origin + "/api/login", {method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({login:"admin", password})});
    assert.equal(setup.status, 200);
    const csrf = (await setup.json()).csrf;
    async function addUser(profile) {
      const response = await fetch(origin + "/api/admin/users", {method:"POST",
        headers:{"Content-Type":"application/json", "X-CSRF-Token":csrf, Cookie:setup.headers.get("set-cookie").split(";")[0]},
        body:JSON.stringify(profile)});
      assert.equal(response.status, 200);
      return response.json();
    }
    await addUser({name:"Наблюдатель",login:"watcher",roles:["organizer"],password});
    const manager = await addUser({name:"Диспетчер",login:"dispatch",roles:["manager"],password});
    await addUser({name:"Автор проверки",login:"author",roles:["organizer"],password});
    const volunteer = await addUser({name:"Техник зала",roles:["volunteer"],managerId:manager.id});
    const helper = await addUser({name:"Помощник смены",roles:["volunteer"],managerId:manager.id});
    browser = await chromium.launch({executablePath:process.env.CHROME_BINARY, args:["--disable-background-networking"]});
    const dispatcher = await login(browser,origin,"dispatch",password,errors);
    const page = await login(browser,origin,"author",password,errors);
    await page.locator('[data-nav="checks"]').click();
    await page.getByText("Проверок пока нет").waitFor();

    const results = await telegram.inline("create",1000,"task Проверьте проекторы; groups A, B, C, D, E");
    const command = results.find(item => item.title === "Задача на проверку холлов").input_message_content.message_text;
    const entities = Array.from(command.matchAll(/^\/[a-z]+/gm), m => ({type:"bot_command",offset:m.index,length:m[0].length}));
    telegram.put({message:{...message(10,room,command,topic),from:member(1000),entities}});
    await until("delivery to all five halls", () => halls.every((_,i) => telegram.cards.has(1101+i)));
    const card = page.locator('[data-check-id="1"]');
    const status = (hall, state) => card.locator('[data-hall="' + hall + '"][data-status="' + state + '"]').waitFor();
    await Promise.all(halls.map(h => status(h,"pending")));
    telegram.tap(1101,"✅ OK","ok-a");
    telegram.tap(1102,"💃 Wait","wait-b");
    telegram.tap(1103,"❌ Fail","fail-c");
    await telegram.inline("seen",1104,"id 1; answer ");
    await Promise.all([status("A","ready"),status("B","wait"),status("C","fail"),status("D","noticed"),status("E","pending")]);
    const summary = await card.locator(".hall-check-summary").innerText();
    assert.match(summary, /Готовы 1 из 5 · Ждём ответа от 2/);
    if (process.env.CHECKS_SCREENSHOT) await page.screenshot({path:resolve(process.env.CHECKS_SCREENSHOT)});
    console.log("Five halls in the coordinator's browser:",summary);
    const comment = "Проверяем кабель HDMI < DVI; нужен техник";
    telegram.put({message:{...message(33,1103,comment),from:member(1103),reply_to_message:telegram.cards.get(1103)}});
    await status("C","comment");
    assert.ok((await card.locator('[data-hall="C"]').innerText()).includes(comment));
    await card.locator('[data-hall="C"] [data-action="check-followup"]').click();
    const form = page.locator("#create-task-form");
    await form.locator("textarea").fill("Проверить кабель проектора");
    await form.locator("[name=checkDestination]").selectOption("shared");
    await form.getByLabel("Hall", {exact:true}).check();
    await form.getByRole("button",{name:"Опубликовать"}).click();
    const detail = page.locator("#task-detail");
    await detail.waitFor();
    assert.match(await detail.innerText(), /#tid1 · зал C/);
    await personalAssignment(telegram, dispatcher, page, volunteer.id, privateValues);
    await page.keyboard.press("Escape");
    await page.locator('[data-nav="checks"]').click();
    await status("C","comment");
    assert.ok((await card.locator('[data-hall="C"]').innerText()).includes(comment));
    await status("E","pending");
    await card.locator('[data-hall="C"] [data-action="check-tasks"]').click();
    await page.locator('[data-open-task="1"]').first().click();
    assert.match(await page.locator("#task-completion").innerText(), /Техник зала/);
    await page.keyboard.press("Escape");
    await page.locator('[data-nav="checks"]').click();

    telegram.tap(1102,"✅ OK","ok-b");
    telegram.tap(1102,"💃 Wait","wait-b"); // Late redelivery of the original callback.
    for (const actor of [1103,1104,1105]) telegram.tap(actor,"✅ OK","ok-"+actor);
    await Promise.all(halls.map(h => status(h,"ready")));
    assert.match(await card.locator(".hall-check-summary").innerText(),/Готовы 5 из 5 · Ждём ответа от 0/);
    assert.equal(db.prepare("SELECT count(*) n FROM task_status_change WHERE subscription_group='B'").get().n,2);
    assert.equal(db.prepare("SELECT state FROM task WHERE id=1").get().state,"ENABLED");
    const moderatorCard = telegram.cards.get(room);
    const pause = moderatorCard.reply_markup.inline_keyboard.flat().find(b => b.callback_data?.startsWith("/activationtask "));
    telegram.put({callback_query:{id:"pause", chat_instance:"local", from:member(1000), data:pause.callback_data, message:moderatorCard}});
    await card.getByText(/Приостановлена/).waitFor();
    assert.equal(db.prepare("SELECT count(*) n FROM task_status_change WHERE subscription_group='C'").get().n,3);
    await moveVolunteer(telegram, dispatcher, page, volunteer.id, helper.id);
    await volunteerPublishes(telegram,page);
    const observer = await login(browser,origin,"watcher",password,errors);
    await observerNotifications(telegram,observer,page,privateValues);
    assert.deepEqual(errors,[]);
    assert.deepEqual(telegram.unexpected,[]);
    assert.equal(exposed, false, "process logs contain a fixture login or bridge credential");
    console.log("PASS hall reports problem → author creates linked task → dispatcher assigns → volunteer receives, accepts and completes in Shemplo → author sees result. Hall confirmation is independent.");
  } catch (e) {
    for (const run of children) console.error(run.output.slice(-5500));
    console.error(telegram.unexpected);
    throw e;
  } finally {
    if (reservation?.listening) await new Promise(resolve => reservation.close(resolve));
    await browser?.close();
    for (const run of children.reverse()) {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill();
      await run.done;
    }
    telegram.server.closeAllConnections();
    await new Promise(resolve => telegram.server.close(resolve));
    db?.close();
    rmSync(dir,{recursive:true,force:true});
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
