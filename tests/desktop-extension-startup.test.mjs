// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { SessionRestoreQueue } from "../../platform/gecko-chrome/chrome/content/session-restore-queue.mjs";
import { extensionStartupFixture } from "./fixtures/extension-startup.mjs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const engine = read("../../runtime/embedder/modules/DesktopEngine.sys.mjs");
const main = read("../../platform/gecko-chrome/chrome/content/main.mjs");
function section(source, first, last) {
  const begin = source.indexOf(first), end = source.indexOf(last, begin);
  assert.ok(begin >= 0 && end > begin, first);
  return source.slice(begin, end);
}

// Exercise Platform selection, Runtime's real readiness signals and Gecko's
// APP_STARTUP listener. Only the page builder and browser hosts are stand-ins.
for (const count of [1, 8]) {
  test(`persistent background begins before the first of ${count} restored requests`, {timeout: 2000}, async () => {
    const { events, context, initializeObservers, background } = extensionStartupFixture();
    initializeObservers();
    const page = await background();
    page.extension.once("background-script-started", () => events.push("background"));
    const records = new Map(), host = {}, idle = [];
    const GET_CORE_SESSION_ID = Symbol(), SET_SESSION_ACTIVE = Symbol(), CREATE_BROWSER = Symbol();
    const queue = new SessionRestoreQueue({hardwareConcurrency: 8});
    const first = count - 1;
    const requested = [];
    const firstLoad = Promise.withResolvers(), backgroundLoad = Promise.withResolvers();
    for (let id = 0; id < count; id++) {
      const session = {
        state: {pendingURL: `https://${id}.example.test/`, navigationId: 0, loading: false},
        [GET_CORE_SESSION_ID]() { return id; },
        [CREATE_BROWSER]({skipLoad}) { assert.ok(skipLoad); events.push(`attach-${id}`); },
        [SET_SESSION_ACTIVE](active) { if (active) events.push("activate"); },
        open() {
          events.push("request");
          requested.push(id);
          Object.assign(this.state, {loading:true, pendingURL:null, navigationId:1});
          (id === first ? firstLoad : backgroundLoad).resolve();
        },
      };
      records.set(id, {session, panel:{hidden:true}, tab:{setAttribute() {}, scrollIntoView() {}}});
    }
    const sessions = [...records.values()].map(record => record.session);
    queue.enqueue(sessions);
    context.Services.tm.idleDispatchToMainThread = task => idle.push(task);
    Object.assign(context, {
      records, sessions, GET_CORE_SESSION_ID, SET_SESSION_ACTIVE, CREATE_BROWSER, host, restoreQueue: queue,
      DesktopExtensionTabs: {activateSession() {}},
      renderLinkStatus() {}, closeCompetingTransientSurfaces() {}, addressEditState: {reset() {}},
      findInPage: {select() {}}, pageTranslation: {select() {}},
      renderActiveSession() {}, persistSessionState() {},
    });
    const { select, content } = vm.runInContext(`
      ${section(engine, "let browserDelayedStartupNotified", "function optionalProperty(")}
      const context = {ownerWindow: host};
      const runtime = new class {
        #extensionsReady = Promise.resolve();
        #sessions = new Set(sessions);
        #sessionContexts = new Map(sessions.map(session => [session, context]));
        #core = {activateSession() { return true; }};
        #assertOpen() {} #notifyExtensionActions() {}
        ${section(engine, "  activateSession(session) {", "  setNavigationDelegate(")}
      }();
      let activeRecord = null;
      ${section(main, "  const selectSession =", "  const forgetClosedSession =")}
      const content = session => ({
        ${section(main, "      onStateChanged: () => updateSessionPresentation(session),", "      onLinkHovered:")}
      });
      ({select: selectSession, content})
    `, context);
    try {
      select(records.get(first));
      assert.equal(records.get(first).panel.hidden, false);
      assert.deepEqual(requested, []);
      await firstLoad.promise;
      assert.deepEqual(events, [
        `attach-${first}`, "activate", "browser-delayed-startup-finished", "extensions-late-startup", "background", "request",
      ]);
      assert.deepEqual(requested, [first]);
      assert.equal(page.builds(), 1);
      if (count > 1) {
        content(sessions[first]).onFirstContentfulPaint({navigationId: 1});
        await backgroundLoad.promise;
        assert.deepEqual(requested, [first, 0]);
        assert.ok(sessions[first].state.loading, "A real paint can release spare slots before load completion");
      }
      assert.equal(idle.length, 1);
      idle[0]();
      assert.equal(events.at(-1), "browser-idle-startup-tasks-finished");
    } finally {
      queue.close();
    }
  });
}
