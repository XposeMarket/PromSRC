// Exercise real request builders without calling accounts, sending messages or publishing.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { getConnector, initConnectorRegistry } from '../src/integrations/connector-registry.js';
import { buildConnectorOAuthBridges } from '../src/connections/connector-oauth-bridges.js';
import { PluginConnectionPlanResolver } from '../src/connections/plugin-plan-resolver.js';
import notion from '../src/extensions/bundled/connectors/notion/runtime.js';
import github from '../src/extensions/bundled/connectors/github/runtime.js';
import vercel from '../src/extensions/bundled/connectors/vercel/runtime.js';
import slackRuntime from '../src/extensions/bundled/connectors/slack/runtime.js';
import stripeRuntime from '../src/extensions/bundled/connectors/stripe/runtime.js';
import * as xNames from '../src/extensions/bundled/connectors/x/x-api-tools.js';
import { LINKEDIN_VERSION } from '../src/integrations/connectors/linkedin.js';

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'provider-shapes-'));
  const original = globalThis.fetch;
  const calls: Array<{url: URL; body: string; method: string; headers: Record<string, string>}> = [];
  const replies: Response[] = [];
  const reply = (value: unknown) => replies.push(Response.json(value));
  const last = () => calls[calls.length - 1];
  globalThis.fetch = async (url, options) => {
    calls.push({url: new URL(String(url)), body: typeof options?.body === 'string' ? options.body : '', method: options?.method || 'GET', headers: {...(options?.headers as Record<string, string> || {})}});
    const response = replies.shift();
    assert.ok(response, `Unexpected call: ${url}`);
    return response;
  };
  try {
    initConnectorRegistry(dir);
    const connector = (id: string): any => Object.assign(getConnector(id)!, {isConnected: () => true, getValidAccessToken: async () => 'fixture'});
    const tools = new Map<string, any>();
    for (const ext of [notion, github, vercel, slackRuntime, stripeRuntime]) ext.register({registerConnector() {}, registerTool(t: any) {tools.set(t.name, t)}} as any);
    // Exercise the bundled list_commits tool with real OAuth and an isolated vault,
    // before the other request-shape tests stub getValidAccessToken.
    const gh = getConnector('github')!;
    gh.saveCredentials('fixture-id', 'fixture-secret');
    const listCommits = () => tools.get('connector_github_list_commits').execute({owner:'org', repo:'project'});
    const callback = async () => {
      const state = new URL(gh.startFlow('42').authUrl).searchParams.get('state')!;
      const mock = globalThis.fetch;
      const pending = gh.handleCallback('fixture-code', state);
      const duringExchange = globalThis.fetch;
      const result = await pending;
      assert.equal(duringExchange, mock, 'OAuth must not replace process-wide fetch, even while awaiting the token');
      return result;
    };
    const checkTokenPost = (call: typeof calls[number], grant: string) => {
      assert.equal(call.url.href, 'https://github.com/login/oauth/access_token');
      assert.equal(call.method, 'POST');
      assert.equal(call.headers.Accept, 'application/json');
      assert.equal(call.headers['Content-Type'], 'application/x-www-form-urlencoded');
      const params = new URLSearchParams(call.body);
      assert.equal(params.get('grant_type'), grant);
      return params;
    };
    reply({error:'bad_verification_code', error_description:'private-marker', access_token:'must-not-save'});
    const rejected = await callback();
    assert.equal(rejected.success, false);
    assert.match(rejected.error || '', /bad_verification_code/);
    assert.doesNotMatch(rejected.error || '', /private-marker|must-not-save/);
    assert.equal(gh.loadTokens(), null);
    assert.ok(checkTokenPost(last(), 'authorization_code').get('code_verifier'));
    reply({refresh_token:'must-not-save'});
    assert.match((await callback()).error || '', /no access token/);
    assert.equal(gh.loadTokens(), null);

    reply({access_token:'old', refresh_token:'rotate-me', expires_in:1, scope:'repo'});
    reply({id:42, login:'fixture'});
    assert.equal((await callback()).success, true);
    const expired = gh.loadTokens()!;
    assert.equal(expired.account_id, '42');
    reply({access_token:'fresh', refresh_token:'rotated', expires_in:28800});
    reply([{sha:'abcd1234', commit:{message:'fixture commit', author:{name:'tester'}}}]);
    assert.match((await listCommits()).result, /abcd123 fixture commit/);
    assert.equal(checkTokenPost(calls.at(-2)!, 'refresh_token').get('refresh_token'), 'rotate-me');
    assert.equal(last().url.pathname, '/repos/org/project/commits');
    assert.equal(last().headers.Authorization, 'Bearer fresh');
    assert.equal(last().headers.Accept, 'application/vnd.github+json');
    assert.equal(gh.loadTokens()?.refresh_token, 'rotated');
    assert.equal(gh.loadTokens()?.account_id, '42');

    // GitHub can return errors with HTTP 200, even in its default form encoding.
    for (const response of [
      new Response('error=bad_refresh_token&error_description=private-marker', {headers:{'Content-Type':'application/x-www-form-urlencoded'}}),
      Response.json({error:'bad_refresh_token', error_description:'private-marker', access_token:'must-not-save'}),
    ]) {
      gh.saveTokens(expired);
      replies.push(response);
      const before = calls.length;
      await assert.rejects(listCommits(), /needs to be reconnected.*bad_refresh_token/);
      assert.equal(gh.authStatus().state, 'reauth_required');
      assert.doesNotMatch(gh.authStatus().reason || '', /private-marker|must-not-save/);
      await assert.rejects(gh.getValidAccessToken(), /needs to be reconnected/);
      assert.equal(calls.length, before + 1, 'no REST call or retry after a rejected grant');
    }
    gh.saveTokens(expired);
    for (const response of [
      Response.json({refresh_token:'must-not-save', expires_in:3600}),
      Response.json({access_token:'  '}),
      Response.json({error:'temporarily_unavailable', access_token:'must-not-save'}),
      new Response('error=private-marker&error_description=must-not-save'),
      new Response('private-marker: invalid JSON'),
      Response.json({error:'private-marker', error_description:'must-not-save'}, {status:503}),
    ]) {
      replies.push(response);
      await assert.rejects(listCommits(), (error: Error) => {
        assert.match(error.message, /token refresh failed/);
        assert.doesNotMatch(error.message, /private-marker|must-not-save|Unexpected token/);
        return true;
      });
      assert.deepEqual(gh.loadTokens(), expired, 'never extend an old grant or mark a transient failure as rejected');
    }
    // The stored slot can switch accounts while the token request is in flight.
    const other = {...expired, account_id:'99', account_email:'other', refresh_token:'other-refresh', access_token:'other-access'};
    reply({access_token:'stale-success'});
    const pending = listCommits();
    gh.saveTokens(other);
    await assert.rejects(pending, /account changed while refreshing/);
    assert.deepEqual(gh.loadTokens(), other);
    gh.saveTokens(expired);
    reply({error:'bad_refresh_token'});
    const staleFailure = listCommits();
    gh.saveTokens(other);
    await assert.rejects(staleFailure, /bad_refresh_token/);
    assert.deepEqual(gh.loadTokens(), other, 'a stale rejection must not flag the replacement account');

    connector('github');
    reply({items:[{number:3, state:'open', title:'example', html_url:'https://example.org/3'}]});
    const issues = await tools.get('connector_github_search').execute({query:'repo:org/project', type:'issues'});
    assert.match(issues.result, /#3 .*example/);
    assert.equal(last().url.pathname, '/search/issues');
    assert.equal(last().url.searchParams.get('q'), 'repo:org/project is:issue');
    connector('notion');
    reply({results:[{object:'database',title:[{plain_text:'Order'},{plain_text:' book'}]}, {object:'page',properties:{Custom:{type:'title',title:[{plain_text:'Invoice'}]}}}]});
    const pages = await tools.get('connector_notion_search').execute({query:'work'});
    assert.match(pages.result,/Order book[\s\S]*Invoice/);
    assert.equal(JSON.parse(last().body).filter,undefined);
    const notionCall = (name:string, args:object) => tools.get('connector_notion_' + name).execute(args);
    const long = 'a'.repeat(1999) + '🚀Z';
    const joined = (parts:any[]) => parts.map(p => p.text.content).join('');
    reply({id:'created'});
    assert.equal((await notionCall('create_page', {parent_page_id:'parent', title:long, content:long})).error, false);
    const created = JSON.parse(last().body);
    assert.equal(joined(created.properties.title.title), long);
    const spans = created.children[0].paragraph.rich_text;
    assert.deepEqual(spans.map((p:any) => p.text.content.length), [1999, 3]);
    assert.equal(joined(spans), long);
    const hundred = Array.from({length:100}, (_, i) => `line ${i}`).join('\n');
    reply({results: Array(100).fill({})});
    assert.equal((await notionCall('append_content', {page_id:'page', content:hundred})).error, false);
    assert.equal(JSON.parse(last().body).children[99].paragraph.rich_text[0].text.content, 'line 99');
    const before = calls.length;
    for (const [name, args] of Object.entries({create_page:{parent_page_id:'p',title:'new'}, append_content:{page_id:'p'}, create_database_entry:{database_id:'db',properties:{}}})) {
      const rejected = await notionCall(name, {...args, content:hundred + '\nextra'});
      assert.equal(rejected.error, true);
      assert.match(rejected.result, /100 blocks/);
    }
    assert.match((await notionCall('append_content', {page_id:'p', content:'x'.repeat(200001)})).result, /100 text spans/);
    assert.equal(calls.length, before, 'reject before creating a partial page, row or append');
    reply({id:'row'});
    const code = 'x'.repeat(2000) + 'Z';
    assert.equal((await notionCall('create_database_entry', {database_id:'db',properties:{},content:'```ts\n' + code + '\n```'})).error, false);
    assert.equal(calls.length, before + 1);
    assert.equal(joined(JSON.parse(last().body).children[0].code.rich_text), code);
    const row = {id:'row',properties:{Custom:{type:'title',title:[{plain_text:'Order'},{plain_text:' book'}]},
      Notes:{rich_text:[{plain_text:'A'},{plain_text:'B'}]}, Count:{number:0}, Done:{checkbox:false}}};
    reply({results:[row]});
    assert.equal((await notionCall('query_database', {database_id:'db'})).result, 'row: Custom: Order book | Notes: AB | Count: 0 | Done: false');
    reply(row); reply({results:created.children});
    assert.equal((await notionCall('get_page', {page_id:'row'})).result, `# Order book\n\nNotes: AB | Count: 0 | Done: false\n\n${long}`);
    const drive = connector('google_drive');
    reply({files:[]}); await drive.searchFiles("Jim's");
    assert.ok(last().url.searchParams.get('q')?.includes("fullText contains 'Jim\\'s'"));
    for (const [type,format] of [['presentation','text/plain'],['spreadsheet','text/csv'],['document','text/plain']]) {
      reply({mimeType:'application/vnd.google-apps.'+type}); replies.push(new Response('content'));
      assert.equal(await drive.readFileContent('item'),'content');
      assert.equal(last().url.searchParams.get('mimeType'),format);
    }
    const analytics = connector('ga4');
    reply({accountSummaries:[{propertySummaries:[{property:'properties/1',displayName:'Shop'}]}],nextPageToken:'next'});
    reply({accountSummaries:[{propertySummaries:[{property:'properties/2'}]}]});
    assert.deepEqual((await analytics.listProperties()).map((p:any)=>p.name),['properties/1','properties/2']);
    assert.equal(last().url.searchParams.get('pageToken'),'next');
    // 403s name the API to enable (Admin for property listing, Data for reports) and never echo provider bodies.
    const leak='provider-body-secret';
    const safe403=(api:string)=>(e:any)=>{assert.match(e.message,/403/);assert.match(e.message,new RegExp(`Google Analytics ${api} API`));assert.equal(e.message.includes(leak),false);return true;};
    replies.push(new Response(leak,{status:403})); await assert.rejects(analytics.listProperties(), safe403('Admin'));
    replies.push(new Response(leak,{status:403})); await assert.rejects(analytics.runReport({metrics:['sessions'],propertyId:'123'}), safe403('Data'));
    replies.push(new Response(leak,{status:403})); await assert.rejects(analytics.getRealtimeUsers('123'), safe403('Data'));
    replies.push(new Response(leak,{status:500})); await assert.rejects(analytics.runReport({metrics:['sessions'],propertyId:'123'}), (e:any)=>{assert.match(e.message,/500/);assert.equal(e.message.includes(leak),false);return true;});
    reply({rows:[{metricValues:[{value:'17'}]}]});
    assert.equal((await analytics.getRealtimeUsers('123')).activeUsers,17);
    assert.equal(JSON.parse(last().body).dimensions,undefined);
    const reddit = connector('reddit');
    const auth = new URLSearchParams(); reddit.decorateAuthParams(auth);
    assert.equal(auth.get('duration'),'permanent'); assert.equal(reddit.cfg.tokenAuthMethod,'basic');
    reply({}); await reddit.searchPosts('music','jazz'); assert.equal(last().url.searchParams.get('restrict_sr'),'1');
    reply({json:{errors:[['RATELIMIT','wait']]}}); await assert.rejects(reddit.submitPost('test','title','text'),/RATELIMIT/);
    assert.equal(new URLSearchParams(last().body).get('api_type'),'json');
    reply({json:{data:{id:'123'},errors:[]}}); await reddit.submitPost('test','title','text');
    // Refresh with basic client auth: Reddit omits refresh_token in the reply, the stored one must survive.
    reddit.cfg.clientId='fixture-id'; reddit.cfg.clientSecret='fixture-secret';
    const basic='Basic '+Buffer.from('fixture-id:fixture-secret').toString('base64');
    const stored={access_token:'old',refresh_token:'keep-r',expires_at:Date.now()-1000,account_id:'r1'};
    reddit.saveTokens(stored);
    reply({access_token:'new',token_type:'bearer',expires_in:3600,scope:'identity read submit history'});
    const refreshed=await reddit.refreshTokens(stored);
    assert.equal(refreshed.access_token,'new'); assert.equal(refreshed.refresh_token,'keep-r');
    assert.equal(reddit.loadTokens().refresh_token,'keep-r'); assert.equal(reddit.loadTokens().access_token,'new');
    assert.equal(last().url.href,'https://www.reddit.com/api/v1/access_token'); assert.equal(last().headers.Authorization,basic);
    const refreshBody=new URLSearchParams(last().body);
    assert.equal(refreshBody.get('grant_type'),'refresh_token'); assert.equal(refreshBody.get('refresh_token'),'keep-r');
    assert.equal(refreshBody.has('client_id'),false); assert.equal(refreshBody.has('client_secret'),false);
    // Disconnect (connector-oauth adapter -> bridge.revoke) revokes the permanent grant with the same basic client auth.
    const redditRevoke = buildConnectorOAuthBridges().reddit.revoke;
    assert.ok(redditRevoke, 'Reddit disconnect must revoke the permanent grant');
    replies.push(new Response('',{status:200})); await redditRevoke();
    assert.equal(last().url.href,'https://www.reddit.com/api/v1/revoke_token'); assert.equal(last().method,'POST');
    assert.equal(last().headers.Authorization,basic);
    assert.equal(new URLSearchParams(last().body).get('token'),'keep-r'); assert.equal(new URLSearchParams(last().body).has('client_secret'),false);
    const slack = connector('slack');
    // Bot-token only: chat:write stays on the bot scope, no user_scope, no search:read.
    slack.cfg.clientId='fixture-id'; slack.cfg.clientSecret='fixture-secret';
    const authorize = new URL(slack.startFlow().authUrl).searchParams;
    const botScopes = (authorize.get('scope') || '').split(/[ ,]+/);
    assert.ok(botScopes.includes('chat:write')); assert.equal(botScopes.includes('search:read'),false);
    assert.equal(authorize.has('user_scope'),false);
    assert.equal(typeof slack.normalizeTokenResponse,'undefined');
    slack.cancelFlow();
    // Real plugin plan resolver: default/read-only plans never request chat:write; only the
    // explicit messages.post write opt-in adds it, and always as a bot scope.
    const resolver = new PluginConnectionPlanResolver(() => []);
    const slackFlowScopes = (scopes?: string[]) => {
      const params = new URL(slack.startFlow(undefined, scopes).authUrl).searchParams; slack.cancelFlow();
      assert.equal(params.has('user_scope'),false);
      const list = (params.get('scope') || '').split(/[ ,]+/).filter(Boolean);
      assert.equal(list.includes('search:read'),false);
      return list;
    };
    for (const requestedCapabilities of [[], ['channels.read','messages.read'], ['messages.post']]) {
      const plan = await resolver.resolve({serviceId:'slack', requestedCapabilities, readOnly:true});
      assert.equal(plan.strategy.readOnly,true);
      assert.equal(plan.strategy.capabilities.includes('messages.post'),false);
      assert.equal(plan.strategy.capabilities.includes('search.read'),false);
      assert.equal(plan.requestedScopes?.includes('chat:write'),false);
      assert.deepEqual(plan.requestedScopes, plan.strategy.authentication?.scopes);
      assert.equal(slackFlowScopes(plan.requestedScopes).includes('chat:write'),false);
    }
    const postPlan = await resolver.resolve({serviceId:'slack', requestedCapabilities:['messages.read','messages.post'], readOnly:false});
    assert.equal(postPlan.strategy.readOnly,false);
    assert.ok(postPlan.strategy.capabilities.includes('messages.post'));
    assert.ok(postPlan.requestedScopes?.includes('chat:write'));
    assert.equal(postPlan.requestedScopes?.some((s:string)=>/search|user/.test(s) && s!=='users:read'),false);
    assert.ok(slackFlowScopes(postPlan.requestedScopes).includes('chat:write'));
    const readWritePlan = await resolver.resolve({serviceId:'slack', requestedCapabilities:['messages.read'], readOnly:false});
    assert.equal(readWritePlan.requestedScopes?.includes('chat:write'),false);
    assert.equal(postPlan.strategy.capabilityContracts?.some((c:any)=>c.id==='search.read'),false);
    const slackManifest = JSON.parse(readFileSync('src/extensions/bundled/connectors/slack/prometheus.extension.json','utf8'));
    assert.doesNotMatch(JSON.stringify({d:slackManifest.description,ui:slackManifest.ui,c:slackManifest.connection}),/search/i);
    assert.ok(slackManifest.ownership.tools.includes('connector_slack_search'));
    assert.match(tools.get('connector_slack_search').description,/Unavailable/);
    const n0=calls.length;
    const slackSearch = await tools.get('connector_slack_search').execute({query:'deploy'});
    assert.equal(slackSearch.error,true); assert.match(String(slackSearch.result),/Slack message search needs a user token, which Prometheus does not request yet\./);
    assert.equal(calls.length,n0);
    const grant = await slack.buildTokens({access_token:'bot',refresh_token:'bot-r',authed_user:{id:'me',access_token:'user',refresh_token:'user-r',expires_in:120}});
    assert.equal(grant.refresh_token,'user-r'); assert.equal(grant.account_id,'me');
    const botGrant = await slack.buildTokens({access_token:'bot',refresh_token:'bot-r',expires_in:43200,authed_user:{id:'me'},team:{id:'T1',name:'Team'}});
    assert.equal(botGrant.access_token,'bot'); assert.equal(botGrant.refresh_token,'bot-r'); assert.equal(botGrant.resource_id,'T1');
    reply({hub_id:123,hub_domain:'shop.example.org'});
    assert.equal((await connector('hubspot').buildTokens({access_token:'fixture'})).resource_name,'shop.example.org');
    reply({organization_id:'org-1'});
    assert.equal((await connector('salesforce').buildTokens({id:'https://example.org/id',access_token:'fixture'})).resource_name,'org-1');
    const stripe:any = getConnector('stripe');
    const saved = process.env.STRIPE_SECRET_KEY;
    try {
      delete process.env.STRIPE_SECRET_KEY; stripe.cfg.clientId='';
      stripe.loadCredentialsFromVault=()=>{stripe.cfg.clientId='fixture'};
      assert.equal(await stripe.getValidAccessToken(),'fixture');
      reply({available: [{amount:12345,currency:'jpy'}, {amount:-75,currency:'eur'}],
        pending: [{amount:500,currency:'JPY'}, {amount:12340,currency:'kwd'}]});
      const balance = await tools.get('connector_stripe_get_balance').execute({});
      assert.equal(balance.result, 'Stripe Account Balance:\n  Available: 12345 JPY\n  Available: -0.75 EUR\n  Pending: 500 JPY\n  Pending: 12.340 KWD');
      const cases: [number, string, string][] = [
        [12345,'usd','123.45 USD'], [12345,'jpy','12345 JPY'], [0,'krw','0 KRW'], [10,'KWD','0.010 KWD'],
        [500,'isk','5.00 ISK'], [500,'ugx','5.00 UGX'], [1045,'huf','10.45 HUF'], [80045,'twd','800.45 TWD'],
        [0,'usd','0.00 USD'], [500,'','(amount unavailable)'],
      ];
      reply({data: cases.map(([amount,currency], i) => ({id:`ch_${i}`, amount, currency, created:1, status:'ok'}))});
      const charges = await tools.get('connector_stripe_list_charges').execute({});
      assert.deepEqual(charges.result.split('\n').map((line:string) => line.split(' | ')[0]),
        cases.map(([, , expected], i) => `ch_${i}: ${expected}`));
    } finally { if(saved !== undefined) process.env.STRIPE_SECRET_KEY=saved; }
    assert.equal(LINKEDIN_VERSION,process.env.LINKEDIN_API_VERSION || '202611');
    const video=join(dir,'test.mp4'); const size=6*1024*1024;
    writeFileSync(video,Buffer.alloc(size));
    const tik=connector('tiktok');
    tik.call=async (_method:string,_path:string,body:any)=>{
      assert.equal(body.source_info.chunk_size,size); assert.equal(body.source_info.total_chunk_count,1);
      return {data:{upload_url:'https://example.org/upload',publish_id:'fixture'}};
    };
    replies.push(new Response('',{status:201})); await tik.uploadVideo(video,{mode:'draft'}); assert.equal(last().method,'PUT');
    const env=tools.get('connector_vercel_env');
    const envCtx={getCredential:(k:string)=>k==='apiKey'?'fixture':undefined};
    // Refusals: one GET, no DELETE, and no hint at a nonexistent ID parameter.
    for(const [envs,target,why] of [
      [[{key:'TEST',id:'1'},{key:'TEST',id:'2'}],'preview',/not found for preview/],
      [[{key:'TEST',id:'3',target:['production','preview']}],'preview',/shared across production, preview/],
      [[{key:'TEST',id:'4',target:['preview']},{key:'TEST',id:'5',target:['preview','development']}],'preview',/ambiguous/],
      [[{key:'TEST',id:'6',target:['production']},{key:'TEST',id:'7',target:['preview']}],undefined,/ambiguous.*Pass target/],
      [[{key:'TEST',id:'8',target:['production','preview']}],undefined,/shared/],
      [[{key:'TEST',id:'9',target:[]}],undefined,/shared across custom or unknown/],
      [[{key:'OTHER',id:'10',target:['preview']}],'preview',/not found/],
    ] as Array<[any[],string|undefined,RegExp]>) {
      reply({envs}); const n=calls.length;
      const result=await env.execute({action:'delete',key:'TEST',projectId:'fixture',target},envCtx);
      assert.equal(result.error,true);assert.match(String(result.result),why);assert.doesNotMatch(String(result.result),/\bID\b|\bid\b/);
      assert.equal(calls.length,n+1);assert.equal(last().method,'GET');
    }
    // Same key on other targets is filtered out first; exactly one single-target record is deleted.
    for(const [envs,target,id] of [
      [[{key:'TEST',id:'11',target:['production']},{key:'TEST',id:'12',target:['preview']},{key:'OTHER',id:'13',target:['preview']}],'preview','12'],
      [[{key:'TEST',id:'14',target:'development'}],'development','14'],
      [[{key:'TEST',id:'15',target:['production']}],undefined,'15'],
    ] as Array<[any[],string|undefined,string]>) {
      reply({envs}); reply({}); const n=calls.length;
      const result=await env.execute({action:'delete',key:'TEST',projectId:'fixture',target},envCtx);
      assert.notEqual(result.error,true,String(result.result));
      assert.equal(calls.length,n+2);assert.equal(last().method,'DELETE');assert.equal(last().url.pathname,`/v9/projects/fixture/env/${id}`);
    }
    // Load the X executor with no access to the real OAuth store or xurl.
    const source=readFileSync('src/extensions/bundled/connectors/x/x-api-client.ts','utf8');
    const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    const api:any={};
    const deps:any={'./x-api-tools.js':xNames,'../../../../config/config':{getConfig:()=>({getConfigDir:()=>dir})},'../../../../auth/x-api-oauth.js':{getValidXApiToken:async()=>'fixture'}};
    new Function('exports','require',js)(api,(id:string)=>deps[id] || {});
    async function x(name:string,args:any){reply({data:[]});const result=await api.executeXApiTool('x_api_'+name,args);assert.ok(result.success,result.error);return last()}
    const search=await x('search_recent',{query:'test',pagination_token:'n',max_results:2});
    assert.equal(search.url.searchParams.get('next_token'),'n');assert.equal(search.url.searchParams.has('pagination_token'),false);
    assert.equal(search.url.searchParams.get('max_results'),'10');
    const add=await x('add_list_member',{list_id:'3',user_id:'7'});
    assert.equal(add.url.pathname,'/2/lists/3/members');assert.deepEqual(JSON.parse(add.body),{user_id:'7'});
    assert.equal((await x('remove_list_member',{list_id:'3',user_id:'7'})).url.pathname,'/2/lists/3/members/7');
    reply({data:{id:'2'}});assert.equal((await x('mute_user',{target_user_id:'7'})).url.pathname,'/2/users/2/muting');
    assert.equal((await x('get_dm_events',{dm_event_fields:['text']})).url.searchParams.get('dm_event.fields'),'text');
    assert.equal((await x('get_personalized_trends',{})).url.pathname,'/2/users/personalized_trends');
    assert.equal(replies.length,0);
    console.log('PASS connector contracts:',calls.length,'intercepted HTTP requests');
  } finally {globalThis.fetch=original;rmSync(dir,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1});
