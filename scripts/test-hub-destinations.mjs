import assert from 'node:assert/strict';
import { hubLinks, openHubDestination } from '../web-ui/src/components/hub-destinations.js';
const visits=[];
const desktop={setMode:id=>visits.push(id),openSettings:id=>visits.push('settings/'+id)};
for(const id of ['models','tasks','schedule','proposals']){
  assert(hubLinks().includes(`data-hub-to="${id}"`));
  openHubDestination(id,desktop);openHubDestination(id,{navigate:url=>visits.push(url)});
}
openHubDestination('unknown',desktop);
assert.deepEqual(visits,['settings/models','#mobile/settings/models','bgtasks','#mobile/tasks','schedule','#mobile/schedule','proposals','#mobile/proposals']);
const phone=[];
openHubDestination('models',{navigate:()=>assert.fail('loses Hub return'),openSettings:id=>phone.push(id)});
assert.deepEqual(phone,['models']);
console.log('PASS Hub destinations on desktop and mobile, unknowns ignored');
