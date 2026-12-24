import { test as base, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../../index.html", import.meta.url), "utf8");
export const alice = { id: "alice", email: "alice@example.test" };

// Only the external SDK boundary is replaced. The real HTML, handlers, forms,
// SupaStore adapter and rendering code run in Chromium. No production requests.
const sdk = `
export function createClient(url, key, config) {
  const t = window.authTest;
  t.config = config;
  const callbacks = [];
  let session = JSON.parse(localStorage.getItem('test-session') || 'null');
  const result = (data, error = null) => ({ data, error });
  const wait = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
  const emit = (event, next) => {
    session = next;
    next ? localStorage.setItem('test-session', JSON.stringify(next)) : localStorage.removeItem('test-session');
    callbacks.forEach(callback => callback(event, next));
  };
  t.emit = emit;
  const respond = async (method, payload, fallback = null) => {
    t.calls.push({ method, payload });
    const reply = t.options.replies?.[method]?.shift();
    if (!reply && method !== 'log_app_open') {
      console.error('UNSCRIPTED_TEST_RESPONSE:' + method);
      return result(null, { message: 'Unscripted test response: ' + method });
    }
    await wait(reply?.delay);
    if (reply?.rows) t.options.rows = reply.rows;
    if (method === 'create_order' && reply?.echo) {
      const saved = { ...reply.data };
      for (const [key, value] of Object.entries(payload)) {
        if (key !== 'p_local_day') saved[key.slice(2)] = value;
      }
      (t.options.rows.orders ??= []).push(saved);
      return result(saved);
    }
    return result(reply && 'data' in reply ? reply.data : fallback, reply?.error);
  };
  const signedIn = () => ({ user: t.options.user || { id: 'alice', email: 'alice@example.test' } });
  return {
    auth: {
      onAuthStateChange(callback) {
        callbacks.push(callback);
        const recovery = t.options.recovery && !sessionStorage.getItem('test-recovery-consumed');
        if (recovery) sessionStorage.setItem('test-recovery-consumed', '1');
        queueMicrotask(() => callback(recovery ? 'PASSWORD_RECOVERY' : 'INITIAL_SESSION', session));
        return { data: { subscription: { unsubscribe() {} } } };
      },
      async getSession() {
        if (t.options.sessionError) return result(null, t.options.sessionError);
        return result({ session });
      },
      async signInWithPassword(payload) {
        t.calls.push({ method: 'signin', payload });
        await wait(t.options.authDelay);
        if (t.options.signinError) return result(null, t.options.signinError);
        const next = signedIn(); emit('SIGNED_IN', next); return result(next);
      },
      async signUp(payload) {
        t.calls.push({ method: 'signup', payload });
        await wait(t.options.authDelay);
        if (t.options.signupError) return result(null, t.options.signupError);
        const next = signedIn();
        if (t.options.autoConfirm) { emit('SIGNED_IN', next); return result({ ...next, session: next }); }
        return result({ user: next.user, session: null });
      },
      async resend(payload) {
        t.calls.push({ method: 'resend', payload });
        return result({}, t.options.resendError);
      },
      async resetPasswordForEmail(email, options) {
        t.calls.push({ method: 'reset', payload: { email, ...options } });
        return result({}, t.options.resetError);
      },
      async updateUser(payload) {
        t.calls.push({ method: 'update', payload });
        if (!session) return result(null, { code: 'session_not_found' });
        if (t.options.updateError) return result(null, t.options.updateError);
        return result({ user: session.user });
      },
      async signOut(payload) {
        t.calls.push({ method: 'signout', payload });
        if (t.options.signoutError) return result(null, t.options.signoutError);
        emit('SIGNED_OUT', null); return result({});
      }
    },
    from(table) {
      let payload = null, operation = 'select', filter = {};
      const run = () => respond(table + '.' + operation, { values: payload, filter });
      return {
        select() { return this; },
        insert(values) { payload = values; operation = 'insert'; return this; },
        update(values) { payload = values; operation = 'update'; return this; },
        eq(key, value) { filter[key] = value; return this; },
        async maybeSingle() {
          if (table !== 'orders' || operation !== 'select') return run();
          t.calls.push({ method: 'orders.select', filter });
          return result(t.options.rows?.orders?.find(row => row.id === filter.id && row.owner_id === filter.owner_id) || null);
        },
        single: run,
        then(resolve, reject) { return run().then(resolve, reject); },
        order() { return this; },
        async range(from, to) {
          t.calls.push({ method: 'load', table, from, to });
          const rows = t.options.rows?.[table] || [];
          const end = Math.min(to + 1, from + (t.options.pageSize || 1000));
          const data = rows.slice(from, end), count = rows.length;
          const reply = t.options.loads?.[table]?.shift();
          if (reply?.hold) await new Promise(resolve => { t.releaseLoad = resolve; });
          else await wait(t.options.loadDelay);
          return { ...result(data, reply?.error || t.options.loadError), count };
        }
      };
    },
    async rpc(method, payload) { return respond(method, payload); },
    storage: { from(bucket) { return {
      upload(path, file, options) { return respond('upload', { bucket, path, name: file.name, size: file.size, options }); },
      createSignedUrl(path, expiresIn) { return respond('signedUrl', { bucket, path, expiresIn }); }
    }; } }
  };
}
`;

export const test = base.extend({
  app: async ({ page }, use) => {
    const errors = [];
    const unexpected = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", message => {
      if (message.text().startsWith("UNSCRIPTED_TEST_RESPONSE:")) errors.push(message.text());
    });
    await use(async (options = {}, path = "/freelancer-sCRM/") => {
      if (options.now) await page.clock.setFixedTime(new Date(options.now));
      await page.addInitScript((options) => {
        window.authTest = { options, calls: [] };
        if (!sessionStorage.getItem("test-initialized")) {
          sessionStorage.setItem("test-initialized", "1");
          if (options.session) localStorage.setItem("test-session", JSON.stringify(options.session));
          if (options.localData) localStorage.setItem("fcrm-local-v3", JSON.stringify(options.localData));
          for (const [key, value] of Object.entries(options.storage || {})) localStorage.setItem(key, value);
        }
        if (options.telegram) {
          const noop = () => {};
          const events = {}, main = { visible: false, active: true }, back = { visible: false };
          window.telegramTest = { events, main, back, calls: [] };
          window.Telegram = { WebApp: {
            initData: "test", initDataUnsafe: options.telegramUser ? { user: options.telegramUser } : {},
            colorScheme: "light", isVersionAtLeast: () => false,
            ready: noop, expand: noop, onEvent: (name, fn) => { events[name] = fn; },
            setHeaderColor: noop, setBackgroundColor: noop,
            openLink: (url) => window.telegramTest.calls.push({ method: "openLink", url }),
            enableClosingConfirmation: () => { window.telegramTest.guarded = true; },
            disableClosingConfirmation: () => { window.telegramTest.guarded = false; },
            MainButton: {
              setParams: (p) => Object.assign(main, { text: p.text, visible: p.is_visible, active: p.is_active }),
              onClick: (fn) => { main.click = fn; }, offClick: () => { main.click = null; },
              hide: () => { main.visible = false; }, hideProgress: noop, showProgress: noop,
              enable: () => { main.active = true; }, disable: () => { main.active = false; }
            },
            BackButton: { onClick: (fn) => { back.click = fn; }, hide: () => { back.visible = false; }, show: () => { back.visible = true; } },
            HapticFeedback: { notificationOccurred: noop, selectionChanged: noop, impactOccurred: noop }
          } };
        }
      }, options);
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin === "https://crm.test") {
          const body = options.local ? html.replace(/SUPABASE_URL: "[^"]+"/, 'SUPABASE_URL: ""') : html;
          return route.fulfill({ contentType: "text/html", body });
        }
        if (url.hostname === "cdn.jsdelivr.net" && url.pathname.includes("@supabase/supabase-js")) {
          return route.fulfill({ contentType: "application/javascript", body: sdk });
        }
        if (url.hostname.endsWith(".supabase.co") && url.pathname === "/auth/v1/user") {
          const headers = {
            "access-control-allow-origin": "https://crm.test",
            "access-control-allow-headers": "authorization, apikey"
          };
          if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
          if (route.request().headers().authorization !== "Bearer valid-signup") {
            return route.fulfill({ status: 401, headers, json: {} });
          }
          return route.fulfill({ headers, json: { ...alice, email_confirmed_at: "2026-12-16T12:00:00Z" } });
        }
        if (url.hostname.endsWith(".supabase.co") && url.pathname === "/functions/v1/google-calendar") {
          const headers = {
            "access-control-allow-origin": "https://crm.test",
            "access-control-allow-methods": "POST, OPTIONS",
            "access-control-allow-headers": "authorization, apikey, content-type"
          };
          if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
          const { action } = route.request().postDataJSON();
          if (action === "status") return route.fulfill({ headers, json: { state: "disconnected" } });
          if (action === "order") return route.fulfill({ status: 409, headers, json: { error: "calendar_disconnected" } });
        }
        if (url.hostname.endsWith(".supabase.co") && url.pathname === "/functions/v1/telegram-digest") {
          const headers = {
            "access-control-allow-origin": "https://crm.test",
            "access-control-allow-methods": "POST, OPTIONS",
            "access-control-allow-headers": "authorization, apikey, content-type"
          };
          if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
          const { action } = route.request().postDataJSON();
          if (action === "status") return route.fulfill({ headers, json: { state: "not_linked" } });
        }
        if (url.hostname === "telegram.org") return route.fulfill({ contentType: "application/javascript", body: "" });
        if (["fonts.googleapis.com", "fonts.gstatic.com"].includes(url.hostname)) return route.fulfill({ contentType: "text/css", body: "" });
        unexpected.push(url.origin + url.pathname);
        return route.abort("blockedbyclient");
      });
      await page.goto("https://crm.test" + path, { waitUntil: "commit" });
    });
    expect(errors, "No uncaught errors in the browser").toEqual([]);
    expect(unexpected, "No unexpected or production network requests").toEqual([]);
  }
});


export { expect };
