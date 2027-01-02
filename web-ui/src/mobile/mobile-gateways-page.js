// The phone's Computers page. The rows and their pages are in mobile-computers.js.
import { renderMobileHeader, wireHeaderActions } from './mobile-shell.js';
import { isMobileGatewayCatalogEnabled, loadGatewayCatalog, onGatewayCatalogChanged, refreshGatewayStatuses } from './mobile-gateway-catalog.js';
import { mountMobileComputers } from './mobile-computers.js';

function openPairingScanner(navigate) {
  try { sessionStorage.setItem('pm_open_pairing_scanner', '1'); } catch {}
  if (typeof window.__pmMobilePairingScanner === 'function') { window.__pmMobilePairingScanner(); return; }
  navigate?.('#mobile/chat');
}

export async function renderMobileGatewaysPage(page, { navigate }) {
  const header = renderMobileHeader({ online: true, showModelBadge: false, leftIcon: 'back', hideTitle: true });
  if (!isMobileGatewayCatalogEnabled()) {
    page.innerHTML = `${header}<main class="pm-body pm-gateways-page step-page"><p class="step-note">Using several computers is turned off on this phone. Your chats still work.</p></main>`;
    wireHeaderActions(page, { onBack: () => navigate?.('#mobile/chat') });
    return page;
  }
  try {
    window.__pmMobileActiveGatewayOrigin = '';
    window.__pmMobileActiveGatewayId = '';
    window.__pmMobileActiveGatewayToken = '';
    window.__pmMobileActiveGatewayExecutionEnabled = false;
  } catch {}
  page.innerHTML = `${header}<main class="pm-body pm-gateways-page"><div id="pm-computers"></div></main>`;
  const computers = mountMobileComputers(page.querySelector('#pm-computers'), { scan: () => openPairingScanner(navigate), type: () => navigate?.('#mobile/pair/add') });
  // From the page of one computer, back goes to all of them first.
  wireHeaderActions(page, { onBack: () => { if (!computers.back()) navigate?.('#mobile/chat'); } });

  const ids = () => loadGatewayCatalog().map((entry) => entry.gatewayId).join();
  let paired = ids();
  const unsubscribe = onGatewayCatalogChanged((detail) => {
    if (detail?.type === 'gateway_identity_migrated') computers.renamed(detail.fromGatewayIds, detail.gateway.gatewayId);
    computers.draw();
    if (ids() !== paired) { paired = ids(); void computers.rescan(); }
  });
  page._pmCleanup = () => { unsubscribe(); computers.stop(); };
  refreshGatewayStatuses().catch(() => {}).finally(computers.draw);
  return page;
}
