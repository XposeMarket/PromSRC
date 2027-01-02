// Disconnected mobile WebKit fixture. Real pairing page/catalog/API; no host tokens or screens.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium, webkit } from 'playwright';

// Local phone QA uses WebKit; the CI image already has Chromium.
const browser = await (process.argv.includes('--chromium') ? chromium : webkit).launch();
const home = 'https://fixture-home.example', other = 'https://fixture-away.example';
const pc = { gatewayId:'home-pc', origin:home, name:'Fixture PC', execution:{enabled:true} };
const files = ['mobile-pairing-page.js', 'mobile-gateway-catalog.js', 'mobile-api.js', 'inline-previews.js'];
const stubs = {
  'mobile-shell.js':`export const renderMobileHeader=()=>'',wireHeaderActions=()=>{};`,
  'state.js':`export const API='';`,
  'account.js':`export const getAccount=()=>({accessActive:true}),checkSessionDetailed=()=>{},mountLoginScreen=()=>{};`,
  'api.js':`export const api=()=>{};`,
  'mobile-pair-computer.js':`export const addScannedComputer=()=>false;`,
  'canvas-list-pages.js':`export const galleryTree=()=>[];`,
  'agent-pets.js':`export const renderAgentPet=()=>'',rememberAgentPets=()=>{};`,
  'chat-error-presentation.js':`export const presentChatError=()=>'';`,
  'history-client.js':`export const createChatHistoryClient=()=>({});`,
  'secret-format-guard.js':`export const assertSafeChatRequest=()=>{};`,
  'mobile-turn-lifecycle.js':`export const MOBILE_STREAM_IDLE_TIMEOUT_MS=1000,readChunkWithIdleTimeout=()=>{},isMobileStreamStallError=()=>false,classifyMobileStreamFailure=()=>'';`,
};
try {
  for (const addMode of [false, true]) {
    const context = await browser.newContext({ viewport:{width:390,height:844},isMobile:true });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', m => { if (m.type()==='error' && process.env.PAIR_QA_DEBUG) console.error(m.text()); });
    page.on('requestfailed', r => { if (process.env.PAIR_QA_DEBUG) console.error('Fixture request failed:',new URL(r.url()).pathname,r.failure()?.errorText); });
    let late, polls = 0, lastGrant;
    await page.route('**/*', async r => {
      const u = new URL(r.request().url()), name = u.pathname.split('/').pop();
      assert.equal(u.origin, home, 'never send credentials to the other PC');
      if (u.pathname === '/') return r.fulfill({contentType:'text/html',body:'<main></main>'});
      if (files.includes(name) || Object.hasOwn(stubs,name)) return r.fulfill({contentType:'text/javascript',body:stubs[name] ?? fs.readFileSync('web-ui/src/mobile/'+name,'utf8')});
      if (u.pathname === '/api/pairing/claim') return r.fulfill({json:{success:true,requestId:'request'}});
      if (u.pathname === '/api/pairing/poll/request') { polls++; return r.fulfill({json:{status:'approved',deviceToken:'fixture-current',deviceId:'phone-current',gateway:pc}}); }
      if (u.pathname === '/api/slow-fixture') { late = r; return; }
      if (u.pathname === '/api/task-live/state') { lastGrant = r.request().headers()['x-pairing-token']; return r.fulfill({json:{active:true}}); }
      throw new Error('Unhandled fixture resource '+u.pathname);
    });
    await page.goto(home);
    await page.evaluate(async ({pc,other}) => {
      const c=await import('/mobile/mobile-gateway-catalog.js'), api=await import('/mobile/mobile-api.js');
      api.setDeviceToken('fixture-old','phone-old');
      c.upsertGateway(pc,{token:'fixture-old',deviceId:'phone-old'});
      c.upsertGateway({gatewayId:'other-pc',origin:other,name:'Other'},{token:'fixture-other',deviceId:'phone-other'});
      c.setMobileActiveGatewayTarget(pc.gatewayId);
      window.slow = api.mobileGatewayFetch('/api/slow-fixture').then(()=>0,e=>e.status);
      window.revoked = 0; window.addEventListener('pm-device-revoked',()=>window.revoked++);
    },{pc,other});
    await page.evaluate(async ({pc,addMode})=>{
      // Fail the first per-PC credential write after the primary slot has been updated.
      const native=Storage.prototype.setItem;
      Storage.prototype.setItem=function(k,v){if(k==='pm_mobile_gateway_token_v1:home-pc'&&v==='fixture-current')return;native.call(this,k,v);};
      window.restore=()=>{Storage.prototype.setItem=native;};
      const qr=btoa(JSON.stringify({...pc,audience:'prometheus-mobile-pairing',expiresAt:Date.now()+60000,challenge:'test-challenge'}));
      const {renderPairPage}=await import('/mobile/mobile-pairing-page.js');
      void renderPairPage(document.querySelector('main'),{code:qr,navigate:()=>{},addMode});
    },{pc,addMode});
    if(addMode) await page.locator('#pm-pair-confirm').click({timeout:5000});
    await page.locator('#pm-pair-retry-save').waitFor({timeout:5000});
    const readKeys=()=>page.evaluate(async()=>{
      const c=await import('/mobile/mobile-gateway-catalog.js'), a=await import('/mobile/mobile-api.js');
      return [a.getDeviceToken(),localStorage.getItem('pm_device_id'),c.getGatewayToken('home-pc'),c.getGatewayDeviceId('home-pc'),c.getGatewayToken('other-pc')];
    });
    assert.deepEqual(await readKeys(),['fixture-old','phone-old','fixture-old','phone-old','fixture-other']);
    await page.evaluate(()=>window.restore()); await page.locator('#pm-pair-retry-save').click();
    await page.locator(addMode?'#pm-pair-done':'#pm-pair-open-chat').waitFor();
    assert.equal(polls,1,'never re-collect an already delivered grant');
    assert(late, 'old request is still in flight');
    await late.fulfill({status:401,json:{error:'old request rejected'}});
    assert.deepEqual(await page.evaluate(async()=>[await window.slow,window.revoked]),[401,0]);
    const expected=['fixture-current','phone-current','fixture-current','phone-current','fixture-other'];
    assert.deepEqual(await readKeys(),expected);
    await page.evaluate(async()=>{const a=await import('/mobile/mobile-api.js');await a.mobileGatewayFetch('/api/task-live/state',{method:'POST',body:'{}'});});
    assert.equal(lastGrant,'fixture-current','same open page uses the approved grant');
    await page.reload();
    await page.evaluate(async()=>{const c=await import('/mobile/mobile-gateway-catalog.js');c.setMobileActiveGatewayTarget(c.getActiveGatewayId());const a=await import('/mobile/mobile-api.js');await a.mobileGatewayFetch('/api/task-live/state',{method:'POST',body:'{}'});});
    assert.equal(lastGrant,'fixture-current');assert.deepEqual(await readKeys(),expected);assert.deepEqual(errors,[]);
    await context.close();
    console.log('PASS',addMode?'same-PC scanner':'primary QR',': both slots + actual Live View request after reload, safe retry, stale 401 and other-PC isolation');
  }
} finally { await browser.close(); }
