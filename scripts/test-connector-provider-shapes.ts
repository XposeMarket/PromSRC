// Exercise real request builders without calling accounts, sending messages or publishing.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { getConnector, initConnectorRegistry } from '../src/integrations/connector-registry.js';
import notion from '../src/extensions/bundled/connectors/notion/runtime.js';
import github from '../src/extensions/bundled/connectors/github/runtime.js';
import vercel from '../src/extensions/bundled/connectors/vercel/runtime.js';
import * as xNames from '../src/extensions/bundled/connectors/x/x-api-tools.js';
import { LINKEDIN_VERSION } from '../src/integrations/connectors/linkedin.js';

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'provider-shapes-'));
  const original = globalThis.fetch;
  const calls: Array<{url: URL; body: string; method: string}> = [];
  const replies: Response[] = [];
  const reply = (value: unknown) => replies.push(Response.json(value));
  const last = () => calls[calls.length - 1];
  globalThis.fetch = async (url, options) => {
    calls.push({url: new URL(String(url)), body: typeof options?.body === 'string' ? options.body : '', method: options?.method || 'GET'});
    const response = replies.shift();
    assert.ok(response, `Unexpected call: ${url}`);
    return response;
  };
  try {
    initConnectorRegistry(dir);
    const connector = (id: string): any => Object.assign(getConnector(id)!, {isConnected: () => true, getValidAccessToken: async () => 'fixture'});
    const tools = new Map<string, any>();
    for (const ext of [notion, github, vercel]) ext.register({registerConnector() {}, registerTool(t: any) {tools.set(t.name, t)}} as any);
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
    replies.push(new Response('',{status:403})); await assert.rejects(analytics.listProperties(), /403/);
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
    const slack = connector('slack');
    const scope = new URLSearchParams({scope:'channels:read search:read'});
    slack.decorateAuthParams(scope);
    assert.equal(scope.get('user_scope'),'channels:read,search:read'); assert.equal(scope.has('scope'),false);
    const userOnly = slack.normalizeTokenResponse({ok:true, authed_user:{access_token:'user',scope:'search:read'}});
    assert.equal(userOnly.access_token,'user'); assert.equal(userOnly.scope,'search:read');
    assert.throws(()=>slack.normalizeTokenResponse({ok:false},true),/Slack rejected/);
    const grant = await slack.buildTokens({access_token:'bot',refresh_token:'bot-r',authed_user:{id:'me',access_token:'user',refresh_token:'user-r',expires_in:120}});
    assert.equal(grant.refresh_token,'user-r'); assert.equal(grant.account_id,'me');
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
    for(const envs of [[{key:'TEST',id:'1'},{key:'TEST',id:'2'}],[{key:'TEST',id:'3',target:['production','preview']}]]) {
      reply({envs}); const n=calls.length;
      const result=await env.execute({action:'delete',key:'TEST',projectId:'fixture',target:'preview'},{getCredential:(k:string)=>k==='apiKey'?'fixture':undefined});
      assert.equal(result.error,true);assert.equal(calls.length,n+1);assert.equal(last().method,'GET');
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
