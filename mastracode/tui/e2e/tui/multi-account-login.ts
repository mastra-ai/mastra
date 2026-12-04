import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { anthropicOAuthProvider } from '@mastra/code-sdk/auth/providers/anthropic';
import { AuthStorage } from '@mastra/code-sdk/auth/storage';
import { createGlobalPatchScope } from './global-patches.js';
import { enableMouseSettings, readMutableSettingsFixture } from './settings-fixture.js';
import type { McE2eScenario } from './types.js';

let scenarioAppDataDir = '';

/**
 * `/login` on a connected provider manages a multi-account registry:
 * add another account, verify labels/active marker, remove an account,
 * and the registry persists on disk with the right active account.
 * Selecting an account opens a submenu (Set as active / Re-authenticate… /
 * Remove…); typed names are postfixed on the provider's full display name
 * ("Anthropic (Claude Pro/Max) <name>"). A renamed account still shows
 * the email its credential belongs to.
 */
export const multiAccountLoginScenario = {
  name: 'multi-account-login',
  description: 'Manages multiple OAuth accounts per provider through /login.',
  testName: 'adds, lists, and removes provider accounts through the /login account manager',
  prepare({ appDataDir, projectDir }) {
    scenarioAppDataDir = appDataDir;
    rmSync(join(appDataDir, 'auth.json'), { force: true });
    const settings = readMutableSettingsFixture(join(appDataDir, 'settings.json'));
    settings.onboarding = {
      ...settings.onboarding,
      completedAt: new Date(0).toISOString(),
      skippedAt: null,
      version: 1,
    };
    settings.customModelPacks = [];
    settings.customProviders = [];
    settings.models = {
      ...settings.models,
      activeModelPackId: null,
      modeDefaults: {},
      subagentModels: {},
    };
    writeFileSync(join(appDataDir, 'settings.json'), JSON.stringify(settings, null, 2));
    mkdirSync(projectDir, { recursive: true });
    enableMouseSettings(appDataDir, { dialogs: true, input: false });
  },
  async inProcessApp({ startMastraCodeApp }) {
    const patches = createGlobalPatchScope();
    let loginCalls = 0;
    patches.setProperty(anthropicOAuthProvider, 'login', async callbacks => {
      loginCalls += 1;
      callbacks.onProgress?.(`MC_MULTI_ACCOUNT_LOGIN_CALL_${loginCalls}`);
      if (loginCalls === 1) {
        return { access: 'mc-multi-a-access', refresh: 'mc-multi-a-refresh', expires: Date.now() + 60 * 60 * 1000 };
      }
      if (loginCalls === 2) {
        // B's credential names its owner, so the manager shows it beside the name typed for it.
        return {
          access: 'mc-multi-b-access',
          refresh: 'mc-multi-b-refresh',
          expires: Date.now() + 60 * 60 * 1000,
          email: 'b@example.com',
        };
      }
      if (loginCalls === 4) {
        // "Add another account" with B's subscription again: same refresh token.
        return {
          access: 'mc-multi-b2-access',
          refresh: 'mc-multi-b-refresh',
          expires: Date.now() + 60 * 60 * 1000,
          email: 'b@example.com',
        };
      }
      if (loginCalls === 5) {
        // "Re-authenticate…" on account A, but the browser signs in to B's subscription, which a
        // peer re-added under a new id while the browser was open. A's model pin must stay on A.
        const peer = new AuthStorage(join(scenarioAppDataDir, 'auth.json'));
        const [accountA, accountB] = peer.listAccounts('anthropic');
        const settingsPath = join(scenarioAppDataDir, 'settings.json');
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
        settings.models.packAccountPreferences = { 'mc-pin-pack': { 'anthropic/claude-pin': accountA!.id } };
        writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
        peer.removeAccount('anthropic', accountB!.id);
        await peer.addAccount(
          'anthropic',
          { access: 'mc-multi-b-access', refresh: 'mc-multi-b-refresh', expires: Date.now() + 60 * 60 * 1000 },
          { label: accountB!.label },
        );
        return {
          access: 'mc-multi-b3-access',
          refresh: 'mc-multi-b-refresh',
          expires: Date.now() + 60 * 60 * 1000,
          email: 'b@example.com',
        };
      }
      // Third call: re-authentication of account A — providers rotate refresh
      // tokens per authorization, so this returns a fresh token set.
      return { access: 'mc-multi-a2-access', refresh: 'mc-multi-a2-refresh', expires: Date.now() + 60 * 60 * 1000 };
    });

    try {
      const app = await startMastraCodeApp();
      return { stop: () => patches.stopApp(app.stop) };
    } catch (error) {
      patches.restore();
      throw error;
    }
  },
  env() {
    return {
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
      MASTRA_GATEWAY_API_KEY: '',
      GOOGLE_GENERATIVE_AI_API_KEY: '',
      GOOGLE_API_KEY: '',
      DEEPSEEK_API_KEY: '',
      CEREBRAS_API_KEY: '',
    };
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Project:\s+mastra/i, terminal);

    // First login on a fresh provider: normal flow + account-name prompt.
    terminal.submit('/login');
    await runtime.waitForScreenText(/select provider to login/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Name this account/i, terminal, 8_000);
    terminal.write('Account A');
    terminal.write('\r');
    await runtime.waitForScreenText(/Logged in to Anthropic/i, terminal, 8_000);

    // Second /login: selector shows the account count, selection opens the manager.
    terminal.submit('/login');
    await runtime.waitForScreenText(/select provider to login/i, terminal, 8_000);
    await runtime.waitForScreenText(/\(1 account\)/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Anthropic \(Claude Pro\/Max\) accounts/i, terminal, 8_000);
    await runtime.waitForScreenText(/Account A/i, terminal, 8_000);
    await runtime.waitForScreenText(/Add another account/i, terminal, 8_000);

    // Rows: [Account A, Add another account, Back].
    terminal.write('\x1b[B');
    await runtime.waitForScreenText(/→ Add another account/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Name this account/i, terminal, 8_000);
    terminal.write('Account B');
    terminal.write('\r');

    // The manager reopens after the add — and the new account is NOT
    // activated: Account A keeps the active marker.
    await runtime.waitForScreenText(/Anthropic \(Claude Pro\/Max\) accounts/i, terminal, 8_000);
    await runtime.waitForScreenText(/Account A\s*✓ active/i, terminal, 8_000);
    await runtime.waitForScreenText(/Account B/i, terminal, 8_000);
    terminal.write('\x1b');
    await runtime.waitForScreenTextAbsent(/Add another account/i, terminal, 8_000);

    // On disk: two accounts, A still active, slot still holds A's tokens.
    terminal.submit(
      `!node -e 'const fs=require("fs"); const a=JSON.parse(fs.readFileSync(process.env.MASTRA_APP_DATA_DIR+"/auth.json","utf8")); const keys=Object.keys(a).filter(k=>k.startsWith("accounts:anthropic:")); console.log("ADD_COUNT="+keys.length); console.log("ADD_ACTIVE="+keys.map(k=>a[k].label+":"+a[k].active).join(",")); console.log("ADD_SLOT_OK="+Boolean(a.anthropic&&a.anthropic.access==="mc-multi-a-access"));'`,
    );
    await runtime.waitForScreenText(/ADD_COUNT=2/i, terminal, 8_000);
    await runtime.waitForScreenText(
      /ADD_ACTIVE=Anthropic \(Claude Pro\/Max\) Account A:true,Anthropic \(Claude Pro\/Max\) Account B:false/i,
      terminal,
      8_000,
    );
    await runtime.waitForScreenText(/ADD_SLOT_OK=true/i, terminal, 8_000);

    // Activate Account B via its submenu: Enter on the account opens
    // [Set as active, Re-authenticate…, Remove…, Back].
    terminal.submit('/login');
    await runtime.waitForScreenText(/\(2 accounts\)/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Account A\s*✓ active/i, terminal, 8_000);
    // Clicks run the same path as Enter: click the account, then its action.
    await terminal.clickText?.('Anthropic (Claude Pro/Max) Account B');
    await runtime.waitForScreenText(/→ Set as active/i, terminal, 8_000);
    await terminal.clickText?.('Set as active');
    await runtime.waitForScreenText(/Switched to Anthropic \(Claude Pro\/Max\) Account B/i, terminal, 8_000);

    // Re-authenticate account A in place from its submenu: fresh tokens
    // (rotated refresh token) must replace A's entry — same label, same
    // position, still inactive because B holds the active slot — without
    // appending a third account.
    terminal.submit('/login');
    await runtime.waitForScreenText(/\(2 accounts\)/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Account B\s*b@example\.com\s*✓ active/i, terminal, 8_000);
    // Rows: [Account A, Account B, Add another account, Back]. Account A is
    // the first row; Enter opens its submenu.
    terminal.write('\r');
    await runtime.waitForScreenText(/accounts › Anthropic \(Claude Pro\/Max\) Account A/i, terminal, 8_000);
    await runtime.waitForScreenText(/Re-authenticate…/i, terminal, 8_000);
    terminal.write('\x1b[B');
    await runtime.waitForScreenText(/→ Re-authenticate…/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Name this account/i, terminal, 8_000);
    // The keep-placeholder names the picked account — an in-place re-auth,
    // not a fresh append (typed names are postfixed on the provider base
    // label). The prompt wraps in the overlay, so assert fragments.
    await runtime.waitForScreenText(/Enter to keep/i, terminal, 8_000);
    await runtime.waitForScreenText(/Account A/i, terminal, 8_000);
    terminal.write('\r'); // keep the label
    // Re-authenticating an inactive account never activates it, so the command
    // reports the account as added-but-not-active rather than switching models.
    await runtime.waitForScreenText(/Added Anthropic \(Claude Pro\/Max\) Account A \(not active\)/i, terminal, 8_000);

    // Registry on disk after re-auth: two entries, A re-keyed to the new
    // refresh token and still inactive with its label preserved; the slot keeps
    // B's tokens because B is the active account.
    terminal.submit(
      `!node -e 'const fs=require("fs"); const a=JSON.parse(fs.readFileSync(process.env.MASTRA_APP_DATA_DIR+"/auth.json","utf8")); const keys=Object.keys(a).filter(k=>k.startsWith("accounts:anthropic:")); const reAuth=keys.find(k=>a[k].label==="Anthropic (Claude Pro/Max) Account A"); const active=keys.find(k=>a[k].active); console.log("REAUTH_COUNT="+keys.length); console.log("REAUTH_REFRESH_OK="+Boolean(reAuth&&a[reAuth].refresh==="mc-multi-a2-refresh")); console.log("REAUTH_ACTIVE="+Boolean(reAuth&&a[reAuth].active)); console.log("REAUTH_ACTIVE_LABEL="+(active?a[active].label:"missing")); console.log("REAUTH_SLOT_OK="+Boolean(a.anthropic&&a.anthropic.access==="mc-multi-b-access"));'`,
    );
    await runtime.waitForScreenText(/REAUTH_COUNT=2/i, terminal, 8_000);
    await runtime.waitForScreenText(/REAUTH_REFRESH_OK=true/i, terminal, 8_000);
    await runtime.waitForScreenText(/REAUTH_ACTIVE=false/i, terminal, 8_000);
    await runtime.waitForScreenText(/REAUTH_ACTIVE_LABEL=Anthropic \(Claude Pro\/Max\) Account B/i, terminal, 8_000);
    await runtime.waitForScreenText(/REAUTH_SLOT_OK=true/i, terminal, 8_000);

    // Adding B's subscription again renews B, says so, and adds no third account.
    terminal.submit('/login');
    await runtime.waitForScreenText(/\(2 accounts\)/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Account B\s*b@example\.com\s*✓ active/i, terminal, 8_000);
    // Rows: [Account A, Account B, Add another account, Back].
    terminal.write('\x1b[B');
    terminal.write('\x1b[B');
    await runtime.waitForScreenText(/→ Add another account/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(
      /Anthropic \(Claude Pro\/Max\) Account B is already signed in\. Its sign-in was renewed, and no account was added\./i,
      terminal,
      8_000,
    );
    await runtime.waitForScreenTextAbsent(/Name this account/i, terminal, 8_000);
    terminal.write('\x1b');
    await runtime.waitForScreenTextAbsent(/Add another account/i, terminal, 8_000);
    terminal.submit(
      `!node -e 'const fs=require("fs"); const a=JSON.parse(fs.readFileSync(process.env.MASTRA_APP_DATA_DIR+"/auth.json","utf8")); const keys=Object.keys(a).filter(k=>k.startsWith("accounts:anthropic:")); console.log("AGAIN_COUNT="+keys.length);'`,
    );
    await runtime.waitForScreenText(/AGAIN_COUNT=2/i, terminal, 8_000);

    // Re-authenticating A with B's subscription renews B and leaves A as it was.
    terminal.submit('/login');
    await runtime.waitForScreenText(/\(2 accounts\)/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Account B\s*b@example\.com\s*✓ active/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/accounts › Anthropic \(Claude Pro\/Max\) Account A/i, terminal, 8_000);
    await runtime.waitForScreenText(/Re-authenticate…/i, terminal, 8_000);
    terminal.write('\x1b[B');
    await runtime.waitForScreenText(/→ Re-authenticate…/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(
      /Anthropic \(Claude Pro\/Max\) Account B is already signed in\. Its sign-in was renewed, and no account was added\./i,
      terminal,
      8_000,
    );
    terminal.submit(
      `!node -e 'const fs=require("fs"); const a=JSON.parse(fs.readFileSync(process.env.MASTRA_APP_DATA_DIR+"/auth.json","utf8")); const keys=Object.keys(a).filter(k=>k.startsWith("accounts:anthropic:")); const acc=k=>keys.map(x=>a[x]).find(r=>r.label==="Anthropic (Claude Pro/Max) Account "+k); console.log("CROSS_COUNT="+keys.length); console.log("CROSS_A_KEPT="+(acc("A").refresh==="mc-multi-a2-refresh")); console.log("CROSS_B_RENEWED="+(acc("B").access==="mc-multi-b3-access"&&acc("B").active===true)); const s=JSON.parse(fs.readFileSync(process.env.MASTRA_APP_DATA_DIR+"/settings.json","utf8")); console.log("CROSS_PIN_KEPT="+(s.models.packAccountPreferences["mc-pin-pack"]["anthropic/claude-pin"]===keys.find(k=>a[k].label==="Anthropic (Claude Pro/Max) Account A").slice("accounts:".length)));'`,
    );
    await runtime.waitForScreenText(/CROSS_COUNT=2/i, terminal, 8_000);
    await runtime.waitForScreenText(/CROSS_A_KEPT=true/i, terminal, 8_000);
    await runtime.waitForScreenText(/CROSS_B_RENEWED=true/i, terminal, 8_000);
    await runtime.waitForScreenText(/CROSS_PIN_KEPT=true/i, terminal, 8_000);

    // Remove the re-authenticated account A from its submenu. A is inactive, so
    // its submenu is the full [Set as active, Re-authenticate…, Remove…, Back].
    terminal.submit('/login');
    await runtime.waitForScreenText(/\(2 accounts\)/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Account B\s*b@example\.com\s*✓ active/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/accounts › Anthropic \(Claude Pro\/Max\) Account A/i, terminal, 8_000);
    await runtime.waitForScreenText(/Set as active/i, terminal, 8_000);
    terminal.write('\x1b[B');
    terminal.write('\x1b[B');
    await runtime.waitForScreenText(/→ Remove…/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Remove "Anthropic \(Claude Pro\/Max\) Account A"\?/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Removed Anthropic \(Claude Pro\/Max\) Account A/i, terminal, 8_000);

    // Registry on disk: exactly one anthropic account left, B active, slot holds B's tokens.
    terminal.submit(
      `!node -e 'const fs=require("fs"); const a=JSON.parse(fs.readFileSync(process.env.MASTRA_APP_DATA_DIR+"/auth.json","utf8")); const keys=Object.keys(a).filter(k=>k.startsWith("accounts:anthropic:")); const rec=a[keys[0]]; console.log("MULTI_ACCOUNT_COUNT="+keys.length); console.log("MULTI_ACCOUNT_LABEL="+rec.label); console.log("MULTI_ACCOUNT_ACTIVE="+rec.active); console.log("MULTI_ACCOUNT_REFRESH_OK="+Boolean(rec&&rec.refresh==="mc-multi-b-refresh")); console.log("MULTI_SLOT_OK="+Boolean(a.anthropic&&a.anthropic.access==="mc-multi-b3-access"));'`,
    );
    await runtime.waitForScreenText(/MULTI_ACCOUNT_COUNT=1/i, terminal, 8_000);
    await runtime.waitForScreenText(/MULTI_ACCOUNT_LABEL=Anthropic \(Claude Pro\/Max\) Account B/i, terminal, 8_000);
    await runtime.waitForScreenText(/MULTI_ACCOUNT_ACTIVE=true/i, terminal, 8_000);
    await runtime.waitForScreenText(/MULTI_ACCOUNT_REFRESH_OK=true/i, terminal, 8_000);
    await runtime.waitForScreenText(/MULTI_SLOT_OK=true/i, terminal, 8_000);

    // Another instance changes the shared file while this TUI stays open.
    const peer = new AuthStorage(join(scenarioAppDataDir, 'auth.json'));
    const previousAccount = peer.getActiveAccount('anthropic')!;
    await peer.addAccount(
      'anthropic',
      { access: 'mc-peer-access', refresh: 'mc-peer-refresh', expires: Date.now() + 60 * 60 * 1000 },
      { label: 'Peer Account' },
    );
    terminal.submit('/login');
    await runtime.waitForScreenText(/\(2 accounts\)/i, terminal, 8_000);
    // A second change while the provider selector is open must also be read
    // before constructing the account manager, not just at command entry.
    peer.removeAccount('anthropic', previousAccount.id);
    terminal.write('\r');
    await runtime.waitForScreenText(/Peer Account\s*✓ active/i, terminal, 8_000);
    terminal.write('\r');
    await runtime.waitForScreenText(/Re-authenticate…/i, terminal, 8_000);
    terminal.write('\x1b');
    terminal.write('\x1b');

    terminal.keyCtrlC();
  },
} satisfies McE2eScenario;
