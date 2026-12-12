// SPDX-License-Identifier: MPL-2.0
// Desktop and Android use the same pinned Gecko startup promises and background logic.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const parentSource = read("../runtime/gecko/toolkit/components/extensions/ExtensionParent.sys.mjs");
const backgroundSource = read("../runtime/gecko/toolkit/components/extensions/parent/ext-backgroundPage.js");
const resetStart = parentSource.indexOf("ExtensionParent._resetStartupPromises = () => {");
const resetEnd = parentSource.indexOf("ExtensionParent._resetStartupPromises();", resetStart);
assert.ok(resetStart >= 0 && resetEnd > resetStart, "exercise the pinned observer implementation");
const resetSource = parentSource.slice(resetStart, resetEnd) + "ExtensionParent._resetStartupPromises();";
const manifestStart = backgroundSource.indexOf("  async onManifestEntry() {");
const manifestEnd = backgroundSource.indexOf("\n  onShutdown(isAppShutdown)", manifestStart);
assert.ok(manifestStart >= 0 && manifestEnd > manifestStart, "exercise the pinned APP_STARTUP branch");
const manifestSource = backgroundSource.slice(manifestStart, manifestEnd);
const primeStart = backgroundSource.indexOf('    extension.once("start-background-script", async () => {');
const primeEnd = backgroundSource.indexOf("\n  onBgInstanceShutdown(", primeStart);
assert.ok(primeStart >= 0 && primeEnd > primeStart, "exercise the pinned primed-request wakeup");
const primedEvents = backgroundSource.slice(primeStart, primeEnd).replace(/\n  }\s*$/, "");

export function extensionStartupFixture() {
  const events = [];
  const observers = new Map();
  const ExtensionParent = {};
  let initializedObservers = false;
  const context = vm.createContext({
    ExtensionParent,
    Services: {
      tm: {},
      obs: { notifyObservers(subject, topic) {
        events.push(topic);
        for (const resolve of observers.get(topic) ?? []) resolve(subject);
      } },
    },
    promiseObserved(topic) {
      return new Promise(resolve => {
        observers.set(topic, [...(observers.get(topic) ?? []), resolve]);
      });
    },
    PrivateBrowsingUtils: { permanentPrivateBrowsing: false },
    EventManager: { clearPrimedListeners() {}, primeListeners() {} },
  });
  function initializeObservers() {
    if (initializedObservers) return;
    initializedObservers = true;
    vm.runInContext(resetSource, context);
  }
  async function background({ persistent = true, startupReason = "APP_STARTUP" } = {}) {
    const extension = new EventEmitter();
    Object.assign(extension, { startupReason, persistentBackground: persistent,
      persistentListeners: new Map([["webRequest", new Map()], ["runtime", new Map()]]),
      hasShutdown: false });
    let builds = 0;
    context.BackgroundBuilder = class {
      constructor(owner) {
        this.extension = owner;
        this.backgroundContextOwner = { canBePrimed: true, bgInstance: null };
      }
      primeBackground() {
        context.builder = this;
        // Invoke the real event-registration tail of Gecko's primeBackground,
        // stubbing only page construction (no process/browser in a Node test).
        vm.runInContext(`(function () { const extension = this.extension; ${primedEvents} }).call(builder);`, context);
      }
      async build() {
        if (this.backgroundContextOwner.bgInstance) return;
        builds++;
        this.backgroundContextOwner.bgInstance = {};
        extension.emit("background-script-started");
      }
    };
    context.extension = extension;
    vm.runInContext(`globalThis.backgroundAPI = { extension, ${manifestSource} };`, context);
    await context.backgroundAPI.onManifestEntry();
    return { extension, builds: () => builds };
  }
  return { events, context, initializeObservers, ExtensionParent, background };
}
