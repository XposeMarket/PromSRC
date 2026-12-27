// Regression: project chats must not also appear in the mobile drawer's plain
// Sessions list when sessions come from the multi-gateway catalog
// (namespaced ids + catalog-sanitized summaries).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pairingRouter = fs.readFileSync(path.join(root, 'src', 'gateway', 'routes', 'pairing.router.ts'), 'utf8');
const mobileShell = fs.readFileSync(path.join(root, 'web-ui', 'src', 'mobile', 'mobile-shell.js'), 'utf8');

// 1. The catalog sanitizer keeps project membership.
const safeFn = pairingRouter.match(/function _safeCatalogSession\(session: any\)[\s\S]*?\n}\n/);
assert.ok(safeFn, '_safeCatalogSession must exist');
assert.match(safeFn[0], /projectId: String\(session\.projectId\)/, 'catalog sessions must carry projectId');
assert.match(safeFn[0], /projectName:/, 'catalog sessions must carry projectName');

// 2. Behavior: evaluate the drawer's project-membership predicate.
const predicateSrc = mobileShell.match(/const inProject = \(session\) => ([\s\S]*?);\n/);
assert.ok(predicateSrc, 'drawer must use a single inProject predicate');
assert.match(pairingRouter, /membership = listSessionProjectMembership\(\)/);
assert.match(pairingRouter, /_safeCatalogSession\(project \? \{ \.\.\.session, projectId: project.id, projectName: project.name/);
const projectSessionIds = new Set(['gw_abc::prom_lw_qa', 'mobile_lw_root', 'gw_abc::prom_other', 'chat_3']);
const predicate = new Function('projectSessionIds', '_drawerSessionView', `return (session) => ${predicateSrc[1]};`);
const inProject = predicate(projectSessionIds, 'active');
assert.ok(predicate(new Set(), 'settled')({id:'gw_xyz::detached', projectId:'old'}), 'settled project chats remain excluded');
assert.equal(inProject({ id: 'gw_abc::prom_lw_qa', targetSessionId: 'prom_lw_qa' }), true);
assert.equal(inProject({ id: 'gw_abc::prom_other', targetSessionId: 'prom_other', gatewayId: 'gw_abc', projectId: 'proj_1' }), true);
assert.equal(inProject({ id: 'gw_other::prom_x', targetSessionId: 'prom_x', gatewayId: 'gw_other', projectId: 'proj_remote' }), false);
assert.equal(inProject({ id: 'gw_other::prom_other', targetSessionId: 'prom_other', gatewayId: 'gw_other', projectId: 'proj_1' }), false, 'same raw id on a different gateway stays visible');
assert.equal(inProject({ id: 'chat_3', projectId: 'proj_9' }), true);
// Direct /api/sessions row.
assert.equal(inProject({ id: 'mobile_lw_root' }), true);
// Plain chats stay in Sessions.
assert.equal(inProject({ id: 'gw_abc::chat_1', targetSessionId: 'chat_1' }), false);
assert.equal(inProject({ id: 'chat_2' }), false);


// 3. Both the active and settled lists use the predicate.
const listBlock = mobileShell.match(/const unpinned = _drawerSessionView === 'settled'[\s\S]*?;\n/);
assert.ok(listBlock, 'unpinned list must exist');
assert.equal((listBlock[0].match(/!inProject\(session\)/g) || []).length, 2, 'active and settled lists must both exclude project chats');

console.log('mobile drawer project dedupe: ok');
