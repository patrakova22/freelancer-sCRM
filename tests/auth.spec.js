import { test as base, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const alice = { id: "alice", email: "alice@example.test" };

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
      return { select() { return this; }, async order() {
        t.calls.push({ method: 'load', table });
        const rows = t.options.rows?.[table] || [];
        await wait(t.options.loadDelay);
        return result(rows, t.options.loadError);
      } };
    },
    async rpc(method) { t.calls.push({ method }); return result(null); }
  };
}
`;

const test = base.extend({
  app: async ({ page }, use) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await use(async (options = {}, path = "/freelancer-sCRM/") => {
      await page.addInitScript((options) => {
        window.authTest = { options, calls: [] };
        if (!sessionStorage.getItem("test-initialized")) {
          sessionStorage.setItem("test-initialized", "1");
          if (options.session) localStorage.setItem("test-session", JSON.stringify(options.session));
        }
        if (options.telegram) {
          const noop = () => {};
          window.Telegram = { WebApp: {
            initData: "test", colorScheme: "light", isVersionAtLeast: () => false,
            ready: noop, expand: noop, onEvent: noop, setHeaderColor: noop, setBackgroundColor: noop,
            MainButton: { hide: noop, hideProgress: noop },
            BackButton: { onClick: noop, hide: noop, show: noop },
            HapticFeedback: { notificationOccurred: noop, selectionChanged: noop }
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
        if (url.hostname === "telegram.org") return route.fulfill({ contentType: "application/javascript", body: "" });
        if (["fonts.googleapis.com", "fonts.gstatic.com"].includes(url.hostname)) return route.fulfill({ contentType: "text/css", body: "" });
        throw new Error("Unexpected network request: " + url.origin + url.pathname);
      });
      await page.goto("https://crm.test" + path, { waitUntil: "commit" });
    });
    expect(errors, "No uncaught errors in the browser").toEqual([]);
  }
});

async function credentials(page, email = "alice@example.test", password = "long-password-123") {
  await page.locator("#auth-email").fill(email);
  await page.locator("#auth-password").fill(password);
}
async function signup(page) {
  await page.getByRole("button", { name: "Регистрация", exact: true }).click();
  await credentials(page);
  await page.locator("#auth-confirm").fill("long-password-123");
}
async function calls(page, method) {
  return page.evaluate((method) => window.authTest.calls.filter((call) => call.method === method), method);
}
async function login(page) {
  await credentials(page);
  await page.locator("#auth-submit").click();
  await expect(page.locator("#app")).toBeVisible();
}

test("registration validates email, password length and confirmation before requesting an account", async ({ page, app }) => {
  await app(); await signup(page);
  await page.locator("#auth-email").fill("invalid-email");
  await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-error")).toContainText("корректный email");
  await credentials(page, "alice@example.test", "short");
  await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-error")).toContainText("8 символов");
  await credentials(page);
  await page.locator("#auth-confirm").fill("different-password");
  await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-error")).toHaveText("Пароли не совпадают.");
  expect(await calls(page, "signup")).toHaveLength(0);
});

test("unconfirmed registration does not open CRM or load private data and clears passwords", async ({ page, app }) => {
  await app(); await signup(page);
  await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-title")).toHaveText("Проверьте почту");
  await expect(page.locator("#app")).toBeHidden();
  await expect(page.locator("#auth-password")).toHaveValue("");
  await expect(page.locator("#auth-confirm")).toHaveValue("");
  expect(await calls(page, "load")).toHaveLength(0);
  expect((await calls(page, "signup"))[0].payload.options.emailRedirectTo).toBe("https://crm.test/freelancer-sCRM/?auth=confirmed");
  const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  expect(storage).not.toContain("long-password-123");
});

test("registration also supports projects with email auto-confirm enabled", async ({ page, app }) => {
  await app({ autoConfirm: true }); await signup(page);
  await page.locator("#auth-submit").click();
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator("#auth-password")).toHaveValue("");
});

test("confirmation can be resent after the cooldown", async ({ page, app }) => {
  await page.clock.install();
  await app(); await signup(page); await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-resend")).toBeVisible();
  await expect(page.locator("#auth-resend")).toBeDisabled();
  await page.clock.fastForward(61000);
  await page.locator("#auth-resend").click();
  await expect(page.locator("#auth-notice")).toContainText("новое письмо");
  expect((await calls(page, "resend"))[0].payload.type).toBe("signup");
  await expect(page.locator("#auth-resend")).toBeDisabled();
});

test("failed login exposes a useful error without entering CRM", async ({ page, app }) => {
  await app({ signinError: { code: "invalid_credentials" } });
  await credentials(page); await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-error")).toHaveText("Неверный email или пароль.");
  await expect(page.locator("#app")).toBeHidden();
  await expect(page.locator("#auth-submit")).toBeEnabled();
});

test("login permits an existing short password and persists the session across refresh", async ({ page, app }) => {
  await app(); await credentials(page, "alice@example.test", "old123");
  await page.locator("#auth-submit").click();
  await expect(page.locator("#app")).toBeVisible();
  await page.reload({ waitUntil: "commit" });
  await expect(page.locator("#app")).toBeVisible();
  expect(await calls(page, "signin")).toHaveLength(0);
});

test("unconfirmed login offers confirmation resend", async ({ page, app }) => {
  await app({ signinError: { code: "email_not_confirmed" } });
  await credentials(page); await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-error")).toContainText("Подтвердите почту");
  await page.locator("#auth-resend").click();
  expect(await calls(page, "resend")).toHaveLength(1);
});

test("pending registration cannot be submitted twice or switched to another mode", async ({ page, app }) => {
  await app({ authDelay: 500 }); await signup(page);
  await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-submit")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Вход", exact: true })).toBeDisabled();
  await page.locator("#auth").evaluate((form) => form.requestSubmit());
  await expect(page.locator("#auth-title")).toHaveText("Проверьте почту");
  expect(await calls(page, "signup")).toHaveLength(1);
});

test("password reset request uses a safe redirect and a neutral account-existence message", async ({ page, app }) => {
  await app({}, "/freelancer-sCRM/?view=metrics&redirect_to=https://evil.test/#tgWebAppData=private");
  await page.locator("#auth-forgot").click();
  await page.locator("#auth-email").fill("alice@example.test");
  await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-notice")).toContainText("Если аккаунт с таким адресом существует");
  expect((await calls(page, "reset"))[0].payload.redirectTo).toBe("https://crm.test/freelancer-sCRM/?auth=recovery");
  await expect(page.locator("#app")).toBeHidden();
});

test("recovery callback opens new-password form, survives refresh and updates password", async ({ page, app }) => {
  await app({ session: { user: alice }, recovery: true }, "/freelancer-sCRM/?auth=recovery#type=recovery&access_token=fake-token&refresh_token=fake-refresh");
  await expect(page.locator("#auth-title")).toHaveText("Новый пароль");
  await expect(page.locator("#app")).toBeHidden();
  expect(await calls(page, "load")).toHaveLength(0);
  expect(page.url()).not.toContain("fake-token");
  await page.reload({ waitUntil: "commit" });
  await expect(page.locator("#auth-title")).toHaveText("Новый пароль");
  await page.locator("#auth-password").fill("new-password-123");
  await page.locator("#auth-confirm").fill("new-password-123");
  await page.locator("#auth-submit").click();
  await expect(page.locator("#app")).toBeVisible();
  expect((await calls(page, "update"))[0].payload.password).toBe("new-password-123");
  expect(await page.evaluate(() => sessionStorage.getItem("fcrm-password-recovery"))).toBeNull();
  await expect(page.locator("#auth-password")).toHaveValue("");
});

test("expired confirmation/recovery link shows an actionable error and strips auth parameters", async ({ page, app }) => {
  await app({}, "/freelancer-sCRM/?auth=recovery#error=access_denied&error_code=otp_expired&error_description=private");
  await expect(page.locator("#auth-error")).toContainText("Ссылка недействительна или устарела");
  await expect(page.locator("#app")).toBeHidden();
  await expect(page.locator("#auth-title")).toHaveText("Забыли пароль?");
  expect(page.url()).toBe("https://crm.test/freelancer-sCRM/");
});

test("query parameter alone does not grant password recovery", async ({ page, app }) => {
  await app({}, "/freelancer-sCRM/?auth=recovery");
  await expect(page.locator("#auth-title")).toHaveText("Заказы и оплаты");
  expect(await calls(page, "update")).toHaveLength(0);
});

test("recovery can be cancelled by signing out its session", async ({ page, app }) => {
  await app({ session: { user: alice }, recovery: true });
  await page.locator("#auth-back").click();
  await expect(page.locator("#auth-title")).toHaveText("Заказы и оплаты");
  await expect(page.locator("#app")).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem("test-session"))).toBeNull();
  expect(await calls(page, "signout")).toHaveLength(1);
});

test("failed password update stays in recovery and lets the user retry", async ({ page, app }) => {
  await app({ session: { user: alice }, recovery: true, updateError: { code: "same_password" } });
  await page.locator("#auth-password").fill("long-password-123");
  await page.locator("#auth-confirm").fill("long-password-123");
  await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-error")).toContainText("отличаться от прежнего");
  await expect(page.locator("#app")).toBeHidden();
  await expect(page.locator("#auth-submit")).toBeEnabled();
});

test("logout removes the session and account drafts", async ({ page, app }) => {
  await app(); await login(page);
  await page.evaluate(() => localStorage.setItem("fcrm-draft-order-alice", '{"version":1,"title":"private"}'));
  await page.getByRole("button", { name: "Профиль и настройки", exact: true }).click();
  await page.locator('[data-action="logout"]').click();
  await expect(page.locator("#auth")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("fcrm-draft-order-alice"))).toBeNull();
  await page.reload({ waitUntil: "commit" });
  await expect(page.locator("#auth")).toBeVisible();
  await expect(page.locator("#app")).toBeHidden();
});

test("failed logout keeps the current session and shows the failure", async ({ page, app }) => {
  await app({ signoutError: { message: "Network failed" } }); await login(page);
  await page.getByRole("button", { name: "Профиль и настройки", exact: true }).click();
  await page.locator('[data-action="logout"]').click();
  await expect(page.locator("#toast")).toContainText("Не удалось выйти");
  await expect(page.locator("#app")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("test-session"))).not.toBeNull();
});

test("signout from another tab prevents pending account data from reopening CRM", async ({ page, app }) => {
  await app({ loadDelay: 400 }); await credentials(page);
  await page.locator("#auth-submit").click();
  await expect.poll(async () => (await calls(page, "load")).length).toBeGreaterThan(0);
  await page.evaluate(() => window.authTest.emit("SIGNED_OUT", null));
  await expect(page.locator("#auth")).toBeVisible();
  await expect(page.locator("#auth-submit")).toBeEnabled();
  await expect(page.locator("#app")).toBeHidden();
});

test("SDK session restore errors do not leave a permanent loading screen", async ({ page, app }) => {
  await app({ sessionError: { message: "Unavailable" } });
  await expect(page.locator("#auth")).toBeVisible();
  await expect(page.locator("#auth-error")).toContainText("восстановить вход");
});

test("rate limiting re-enables login and shows a useful message", async ({ page, app }) => {
  await app({ signinError: { code: "over_request_rate_limit", status: 429 } });
  await credentials(page); await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-error")).toContainText("Слишком много попыток");
  await expect(page.locator("#auth-submit")).toBeEnabled();
});

test("local demo requires no password and performs no cloud authentication", async ({ page, app }) => {
  await app({ local: true });
  await expect(page.locator("#auth-email")).toBeHidden();
  await expect(page.locator("#auth-password")).toBeHidden();
  await page.getByRole("button", { name: "Открыть демоверсию" }).click();
  await expect(page.locator("#app")).toBeVisible();
  const db = await page.evaluate(() => JSON.parse(localStorage.getItem("fcrm-local-v3")));
  expect(db.users).toHaveLength(1);
  expect(db.users[0]).not.toHaveProperty("password");
  expect(await calls(page, "signin")).toHaveLength(0);
});

test("registration remains accessible in Telegram on a narrow screen", async ({ page, app }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await app({ telegram: true }); await signup(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.locator("#auth-submit")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("signup-mobile.png"), fullPage: true });
  await page.locator("#auth-submit").click();
  await expect(page.locator("#auth-title")).toHaveText("Проверьте почту");
});

test("switching accounts ends recovery for the old account and clears its password", async ({ page, app }) => {
  await app({ session: { user: alice }, recovery: true });
  await page.locator("#auth-password").fill("private-new-password");
  await page.evaluate(() => window.authTest.emit("SIGNED_IN", { user: { id: "bob", email: "bob@example.test" } }));
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator("#auth-password")).toHaveValue("");
  expect(await page.evaluate(() => sessionStorage.getItem("fcrm-password-recovery"))).toBeNull();
  await page.getByRole("button", { name: "Профиль и настройки", exact: true }).click();
  await expect(page.locator("#menu-email")).toHaveText("bob@example.test");
  expect(await calls(page, "update")).toHaveLength(0);
});
