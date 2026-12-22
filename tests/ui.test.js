'use strict';
// Browser test of the TV UI against a mocked LS2 bridge. Skipped when
// Playwright/Chromium is not available (e.g. minimal CI images).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

let chromium = null;
try { chromium = require('playwright').chromium; } catch (e) {
  try { chromium = require('playwright-core').chromium; } catch (e2) { chromium = null; }
}

test('UI: privacy, startup, maintenance, LAN detail, hosts, warnings and 720p layout', {skip: !chromium && 'playwright not installed'}, async () => {
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  try {
    const page = await browser.newPage({viewport: {width: 1920, height: 1080}});
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    await page.addInitScript(() => {
      const off = {rules: false, ipv4: false, dns: false, ipv6: false, lan: true};
      const state = {
        returnValue: true, version: '0.2.0', serviceVersion: '0.2.0', mode: 'online', verified: false, checks: off,
        lan: {auto: true, exceptions: [], networks: [{cidr: '192.168.77.0/24', dev: 'wlan0', auto: true, ok: true}], rejected: []},
        bootPrivacy: false, remaining: 0, hosts: {'media.example.test': '192.168.77.10'}, hostWarnings: [],
        supported: true, unsupportedReasons: [], networkError: '', hostError: ''
      };
      window.__state = state;
      window.PalmServiceBridge = function () {};
      window.PalmServiceBridge.prototype.call = function (uri, payload) {
        const method = uri.split('/').pop();
        const p = JSON.parse(payload);
        if (method === 'privacy') { state.mode = 'privacy'; state.verified = true; state.checks = {rules: true, ipv4: true, dns: true, ipv6: true, lan: true}; }
        if (method === 'maintenance') { state.mode = 'maintenance'; state.verified = false; state.remaining = p.minutes * 60; state.checks = off; }
        if (method === 'boot') state.bootPrivacy = p.enabled;
        if (method === 'hostAdd') state.hosts[p.host] = p.ip;
        if (method === 'hostRemove') delete state.hosts[p.host];
        setTimeout(() => this.onservicecallback(JSON.stringify(state)), 20);
      };
    });
    await page.goto('file://' + path.resolve(__dirname, '../app/index.html'));
    await page.getByText('Internet access available').waitFor();
    await page.getByText('Local network: 192.168.77.0/24 (wlan0)').waitFor();
    assert.strictEqual(await page.locator('#boot').isDisabled(), true, 'startup cannot be enabled before verification');
    await page.locator('#privacy').click();
    await page.getByText('Privacy active', {exact: true}).waitFor();
    await page.locator('#boot').click();
    await page.locator('#boot:text-is("On")').waitFor();
    await page.locator('[data-minutes="15"]').click();
    await page.getByText('Maintenance · 15:00', {exact: true}).waitFor();
    await page.locator('#host').fill('other.example.test');
    await page.locator('#address').fill('192.168.77.20');
    await page.locator('#add').click();
    await page.getByText('other.example.test', {exact: true}).waitFor();
    await page.locator('[data-host="other.example.test"]').click();
    await page.getByText('other.example.test', {exact: true}).waitFor({state: 'detached'});
    // Upgrade not finished and unsupported TV warnings.
    await page.evaluate(() => { window.__state.version = '0.1.9'; window.__state.mode = 'online'; window.__state.supported = false; window.__state.unsupportedReasons = ['IPv6 is present but cannot be disabled through sysctl.']; });
    await page.locator('#refresh').click();
    await page.getByText(/Run setup\.sh again/).waitFor();
    assert.match(await page.locator('#notice').textContent(), /Unsupported on this TV/);
    assert.strictEqual(await page.locator('#privacy').isDisabled(), true, 'unsupported TV cannot enable');
    await page.evaluate(() => { window.__state.lan.networks = []; window.__state.lan.rejected = [{cidr: '100.64.0.0/10', dev: 'eth0', reason: 'not an RFC 1918 private subnet'}]; });
    await page.locator('#refresh').click();
    await page.getByText(/No supported local network detected\. Not allowed automatically: 100\.64\.0\.0\/10/).waitFor();
    // Degraded states and foreign routing are explicit, never "Privacy active".
    await page.evaluate(() => {
      Object.assign(window.__state, {version: '0.2.0', supported: true, unsupportedReasons: [], mode: 'privacy', verified: false,
        degraded: {kind: 'reactivation', error: 'Privacy could not be re-enabled after maintenance: Unexpected routing rule at 600.', since: 1, attempts: 3, ipv4Released: true, ipv6Restored: true},
        foreignRouting: ['rule 600: from all lookup 50']});
    });
    await page.locator('#refresh').click();
    await page.getByText('Privacy not restored', {exact: true}).waitFor();
    assert.match(await page.locator('#state-note').textContent(), /IPv4 released · IPv6 restored · auto-retry 3/);
    const note = await page.locator('#notice').textContent();
    assert.match(note, /Other routing rules may bypass protection: rule 600/);
    assert.match(note, /re-enabled after maintenance[\s\S]*run recovery/);
    await page.evaluate(() => { Object.assign(window.__state, {mode: 'online', degraded: {kind: 'rollback', error: 'IPv4 rules could not all be removed.', since: 1, attempts: 1, ipv4Released: false, ipv6Restored: false}, foreignRouting: [], unownedRules: [{pref: 11199, text: 'from all prohibit'}]}); });
    await page.locator('#refresh').click();
    await page.getByText('Rollback incomplete', {exact: true}).waitFor();
    assert.match(await page.locator('#state-note').textContent(), /IPv4 partly blocked · IPv6 still off/);
    assert.match(await page.locator('#notice').textContent(), /Leftover rules/);
    assert.deepStrictEqual(errors, []);
    await page.setViewportSize({width: 1280, height: 720});
    const clipped = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth || document.documentElement.scrollHeight > window.innerHeight);
    assert.strictEqual(clipped, false, 'no page overflow at 720p');
    const inner = await page.evaluate(() => Array.prototype.map.call(document.querySelectorAll('section'), x => x.scrollHeight - x.clientHeight));
    assert.ok(inner.every(d => d <= 1), 'no content overflowing a panel at 720p: ' + inner);
    const overlap = await page.evaluate(() => Array.prototype.some.call(document.querySelectorAll('main, section'), x => document.querySelector('footer').getBoundingClientRect().top < x.getBoundingClientRect().bottom - 1));
    if (process.env.UI_SCREENSHOT) await page.screenshot({path: process.env.UI_SCREENSHOT});
    assert.strictEqual(overlap, false, 'footer does not overlap panels');
    if (process.env.UI_SCREENSHOT) await page.screenshot({path: process.env.UI_SCREENSHOT});
  } finally { await browser.close(); }
});
